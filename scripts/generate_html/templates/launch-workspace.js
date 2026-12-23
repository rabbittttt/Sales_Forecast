  function bindCampaignDates(root,target) {
    if(!target || !window.parent || window.parent===window || !/^https?:$/.test(location.protocol))return;
    let portal;
    try {portal=window.parent.planHubFrameAccount;}catch{return;}
    if(!portal || !location.pathname.includes('/forecast/') || DATA.config?.sandbox_replay)return;
    const source=new URL('../vehicle-config/timing.js',new URL('.',location.href));
    for(const button of root.querySelectorAll('[data-campaign-dates]')){
      button.hidden=false;
      button.onclick=async()=>{
        button.disabled=true;
        try {
          if(!window.openCampaignTiming)await new Promise((resolve,reject)=>{
            const script=document.createElement('script');
            script.src=source.href;
            script.onload=resolve;
            script.onerror=()=>reject(Error('无法加载车型配置，请检查工作台权限或版本'));
            document.head.append(script);
          });
          await window.openCampaignTiming({model:target.primary_generation||target.name,
            secondary:target.secondary_generation||'',group:button.dataset.campaignDates,
            afterPublish:()=>{button.textContent='已发布 · 待预测刷新';}});
        }catch(error){button.textContent=error.message;}
        finally{button.disabled=false;}
      };
    }
  }
  let forecastRailObserver, onResizeScrollHints;
  function releaseForecastWorkspace(){
    forecastRailObserver?.disconnect();
    forecastRailObserver=null;
    if(onResizeScrollHints)window.removeEventListener('resize',onResizeScrollHints);
    onResizeScrollHints=null;
  }
  function bindForecastWorkspaceV2(){
    releaseForecastWorkspace();
    const root=document.querySelector('.forecast-workspace.forecast-v2');if(!root)return;
    // Only pin controls that fit in the actual page scroller; taller rails scroll normally.
    const scroller=document.querySelector('#page'),rails=[...root.querySelectorAll('.forecast-controls-rail')];
    forecastRailObserver=new ResizeObserver(()=>{
      const available=Math.min(window.innerHeight,scroller?.clientHeight||window.innerHeight)-16;
      const fits=rails.map(rail=>rail.offsetHeight>0&&rail.offsetHeight<=available);
      rails.forEach((rail,index)=>rail.dataset.sticky=String(fits[index]));
    });
    rails.forEach(rail=>forecastRailObserver.observe(rail));
    if(scroller)forecastRailObserver.observe(scroller);
    const data=JSON.parse(root.dataset.forecastConfig||'{}'),historyList=data.history||[],history=new Map(historyList.map(item=>[item.model,item])),targetList=[...data.targets||[],...data.steady_targets||[]],actualList=[...data.steady_actuals||[],...data.actuals||[]],modelAliases=data.model_aliases||{};
    bindVehiclePrices(root, data);
    bindCampaignDates(root,data.target);
    if(data.target?.schedule){
      const settings=root._forecastNavSettings||root;
      for(const control of settings.querySelectorAll('[data-forecast-target]')){
        if(['smallStartDate','smallDays','launchDate','days'].includes(control.dataset.forecastTarget))
          control.dataset.publishedTiming='true';
      }
    }
    root._forecastSubjectId=state.subject+(data.target?.secondary_generation?'|'+forecastModelKey(data.target.name):'');root._forecastTouched=new Set();
    const modelKey=value=>forecastModelKey(value,modelAliases),sameModel=(a,b)=>sameForecastModel(a,b,modelAliases),findTarget=name=>targetList.find(item=>sameModel(item.name,name)),findActual=name=>actualList.find(item=>sameModel(item.model,name));
    const findStageActual=(name,stage)=>{const base=findActual(name),variant=base?.stage_profiles?.[stage];return variant?{...base,...variant}:base};
    const isoDate=date=>[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
    const calendarConfig=data.china_calendar||{},holidayMap=new Map(Object.entries(calendarConfig.holidays||{})),adjustedWorkdays=new Set(calendarConfig.adjusted_workdays||[]),publishedYears=new Set((calendarConfig.published_years||[]).map(Number));
    const calendarType=(launchDate,index)=>{const launch=launchDate?new Date(`${launchDate}T00:00:00`):null;if(!launch||Number.isNaN(launch.getTime())||isoDate(launch)!==launchDate)return {date:'',type:'workday',label:'工作日',name:'',adjusted:false,official:false};launch.setDate(launch.getDate()+index);const date=isoDate(launch),official=publishedYears.has(launch.getFullYear());if(adjustedWorkdays.has(date))return {date,type:'workday',label:'调休工作日',name:'调休上班',adjusted:true,official:true};if(holidayMap.has(date))return {date,type:'holiday',label:holidayMap.get(date),name:holidayMap.get(date),adjusted:false,official:true};if(launch.getDay()===0||launch.getDay()===6)return {date,type:'weekend',label:'周末',name:'',adjusted:false,official};return {date,type:'workday',label:'工作日',name:'',adjusted:false,official}};
    const dayIndexForDate=(launchDate,value)=>{const launch=launchDate?new Date(`${launchDate}T00:00:00`):null,date=value?new Date(`${value}T00:00:00`):null;if(!launch||!date||Number.isNaN(launch.getTime())||Number.isNaN(date.getTime()))return -1;return Math.round((date-launch)/86400000)};
    const calendarProfile=(launchDate,days)=>{if(!launchDate)return {valid:false,days:0,early_types:[]};const rows=Array.from({length:Math.max(1,Number(days||35))},(_,index)=>calendarType(launchDate,index)),names=[...new Set(rows.map(row=>row.name).filter(Boolean))];return {valid:true,days:rows.length,workdays:rows.filter(row=>row.type==='workday').length,weekends:rows.filter(row=>row.type==='weekend').length,holidays:rows.filter(row=>row.type==='holiday').length,adjusted_workdays:rows.filter(row=>row.adjusted).length,holiday_names:names,early_types:rows.slice(0,14).map(row=>row.type),covered:rows.every(row=>row.official)}};
    const calendarSimilarity=(left,right)=>{if(!left?.valid||!right?.valid||!left.early_types?.length||!right.early_types?.length)return NaN;const ratio=(a,b)=>Math.max(0,1-Math.abs(Number(a||0)-Number(b||0))/Math.max(Number(a||0),Number(b||0),1)),pairs=left.early_types.map((value,index)=>[value,right.early_types[index]]).filter(([,value])=>value),early=pairs.length?pairs.filter(([a,b])=>a===b).length/pairs.length:NaN;return Number.isFinite(early)?(0.5*ratio(left.holidays,right.holidays)+0.35*early+0.15*ratio(left.adjusted_workdays,right.adjusted_workdays)):NaN};
    const chosen=()=>{const result={};root.querySelectorAll('[data-forecast-ref]').forEach(select=>(result[select.dataset.forecastRef]??=[]).push(history.get(select.value)));return result};
    const weightControls=new Map([...root.querySelectorAll('[data-forecast-ref-weight][data-ref-slot]')].map(control=>
      [`${control.dataset.forecastRefWeight}:${control.dataset.refSlot}`,control]));
    const slotWeight=(index,task)=>{const raw=Number(weightControls.get(`${task}:${index}`)?.value);return Number.isFinite(raw)&&raw>=0?raw/100:index===0?.7:index===1?.3:0};
    const weighted=(items,field,fallback,task)=>window.ForecastMath.weightedObserved((items||[]).map((item,index)=>({value:item?.[field],weight:slotWeight(index,task)})),fallback);
    const parameterReference=(items,field,task,fallback=NaN)=>window.ForecastMath.referenceParameter((items||[]).map((item,index)=>({item,weight:slotWeight(index,task)})),field,fallback);
    const scoringSmall=(name,configured,smallEndDate)=>{
      const result=root._smallForecastResult;
      const ongoing=configured?.has_small!==false&&(smallEndDate>=todayIso()||!!result?.extensionEnd&&sameModel(result.name,name));
      if(ongoing&&result&&!result.error&&sameModel(result.name,name)&&result.date===todayIso()&&Number.isFinite(result.total)&&result.total>0)return {value:result.total,estimated:true};
      if(ongoing)return {value:NaN,estimated:false};
      return {value:root._smallForecastLinked?Number(configured?.small||0):Number(root.querySelector('[data-forecast-input="small"]')?.value||0),estimated:false};
    };
    // Honour the limits already declared by the editable day-count controls.
    // Invalid drafts keep their raw input, but never allocate forecast arrays.
    const targetSettings = root._forecastNavSettings || root;
    const targetDayValue=key=>{const control=targetSettings.querySelector(`[data-forecast-target="${key}"]`);return control?.validity?.valid===false?'':control?.value;};
    const windowInputErrors=()=>Object.fromEntries([['days','launch','首销天数'],['smallDays','small','小订天数']].flatMap(([key,stage,label])=>{const control=targetSettings.querySelector(`[data-forecast-target="${key}"]`);return control&&!control.disabled&&control.validity?.valid===false?[[stage,`${label}须为${control.min}～${control.max}的整数，请修正参数。`]]:[]}));
    const targetState=()=>{const name=data.target?.name||'',configured=findTarget(name),launchDate=targetSettings.querySelector('[data-forecast-target="launchDate"]')?.value||'',windowConfig={...data.target,...configured},windows=window.ForecastMath.forecastWindows(windowConfig,{launchDate,days:targetDayValue('days'),smallStartDate:targetSettings.querySelector('[data-forecast-target="smallStartDate"]')?.value,smallDays:targetDayValue('smallDays')}),launchDay=launchDate?new Date(`${launchDate}T00:00:00`):null,weekday=launchDay&&!Number.isNaN(launchDay.getTime())?['周日','周一','周二','周三','周四','周五','周六'][launchDay.getDay()]:(configured?.launch_weekday||data.target?.launch_weekday||'未维护');
      const small = scoringSmall(name, windowConfig, windows.smallEndDate);
      return {name,schedule:windowConfig.schedule,primary_generation:windowConfig.primary_generation,price_yuan:windowConfig.price_yuan,
        windowInputErrors:windowInputErrors(),releaseDefaults:windowConfig,hasSmall:windowConfig.has_small,tier:targetSettings.querySelector('[data-forecast-target="tier"]')?.value||'',energy:targetSettings.querySelector('[data-forecast-target="energy"]')?.value||'',node:targetSettings.querySelector('[data-forecast-target="node"]')?.value||'',weekday,smallPeriod:targetSettings.querySelector('[data-forecast-target="smallPeriod"]')?.value||'未维护',period:targetSettings.querySelector('[data-forecast-target="period"]')?.value||'未维护',launchDate,days:windows.days,small:small.value,smallEstimated:small.estimated,endDate:windows.endDate,configuredLaunchDate:configured?.launch_date||'',smallStartDate:windows.smallStartDate,smallEndDate:windows.smallEndDate,smallDays:windows.smallDays,steadyStartDate:windows.steadyStartDate,windowChanged:windows.launchChanged,smallDateSourceLabel:configured?.small_date_source_label||data.target?.small_date_source_label||'',steadyDateSourceLabel:configured?.steady_date_source_label||data.target?.steady_date_source_label||'',dateSourceLabel:configured?.date_source_label||'日期数据缺失',selectedSource:configured?.selected_source||'missing',selectedSourceLabel:configured?.selected_source_label||'数据缺失',fieldSources:configured?.field_sources||{},missingFields:configured?.missing_fields||[],validationIssues:configured?.validation_issues,hardErrors:configured?.hard_errors||[],dataError:!!configured?.data_error,dataMissing:!!configured?.data_missing,sourceLatestDate:configured?.source_latest_date||''}};
    const configuredAsOfDate=String(DATA.config?.forecast_as_of_date||'').trim(),todayIso=()=>/^\d{4}-\d{2}-\d{2}$/.test(configuredAsOfDate)?configuredAsOfDate:isoDate(new Date());
    const absoluteStage=target=>window.ForecastMath.launchStage(target,todayIso());
    const actualForTarget=target=>{const base=findActual(target.name),stage=absoluteStage(target).key,variant=base?.stage_profiles?.[stage];return variant?{...base,...variant}:base};
    const withLaunchExtension=(target,end)=>{
      if(!end||end<=target.endDate)return target;
      const next=calendarType(end,1).date;
      return {...target,originalLaunchEnd:target.endDate,endDate:end,days:dayIndexForDate(target.launchDate,end)+1,
        steadyStartDate:target.steadyStartDate>next?target.steadyStartDate:next};
    };
    const signalsByTarget=new WeakMap();
    const actualSignals=target=>{
      if(signalsByTarget.has(target))return signalsByTarget.get(target);
      const today=launchScoreCutoff(),actual=actualForTarget(target),indexed=[...(actual?.days||[])].filter(row=>row.date&&row.date<today).map(row=>({...row,index:dayIndexForDate(target.launchDate,row.date)})).filter(row=>row.index>=0&&row.index<target.days).sort((a,b)=>a.index-b.index),byIndex=new Map(indexed.map(row=>[row.index,row])),days=[];for(let index=0;byIndex.has(index);index+=1)days.push(byIndex.get(index));const d1=byIndex.get(0),d2=byIndex.get(1),stageInfo=absoluteStage(target);
      const signals={actual,days,d1,d2,stage:stageInfo.key==='active'?`${stageInfo.label} · D${stageInfo.day}`:stageInfo.label,stageInfo};
      signalsByTarget.set(target,signals);
      return signals;
    };
    const observed=window.ForecastMath.observedQuantity,ratio=window.ForecastMath.observedRatio;
    const launchScoreCutoff=()=>{
      const businessDate=todayIso(), generated=String(DATA.meta?.generated_at||'').slice(0,10);
      return /^\d{4}-\d{2}-\d{2}$/.test(generated)&&generated<businessDate?generated:businessDate;
    };
    const closeness=(a,b,floor=.05)=>Number.isFinite(a)&&Number.isFinite(b)?Math.max(0,1-Math.abs(a-b)/Math.max(Math.abs(a),Math.abs(b),floor)):NaN;
    const averageCloseness=pairs=>{const values=pairs.map(([a,b,floor])=>closeness(a,b,floor)).filter(Number.isFinite);return values.length?values.reduce((sum,value)=>sum+value,0)/values.length:NaN};
    const normalizedCumulative=values=>{const known=values.map(observed);if(!known.every(Number.isFinite))return [];let running=0;const cumulative=known.map(value=>(running+=value)),terminal=cumulative.at(-1)||0;return terminal>0?cumulative.map(value=>value/terminal):[]};
    const curveShapeCloseness=(currentDaily,referenceDaily)=>{const count=Math.min(currentDaily.length,referenceDaily.length);if(count<3)return NaN;const current=normalizedCumulative(currentDaily.slice(0,count)),reference=normalizedCumulative(referenceDaily.slice(0,count));if(!current.length||!reference.length)return NaN;const values=current.slice(0,-1).map((value,index)=>closeness(value,reference[index],.05)).filter(Number.isFinite);return values.length?values.reduce((sum,value)=>sum+value,0)/values.length:NaN};
    // 直接使用最终权重，车系与年款、价格合计占其余 13%。
    const scoreSpecs={
      hourly:[
        ['发布时间','release_hour',.16],['小时新增归一化形状','hour_slope',.435],['观测窗口累计占比','hour_progress',.275],
      ],
      small_progress:[
        ['产品档位','tier',.04],['能源类型','energy',.02],['首销天数','days',.03],
        ['总小订量级','size',.05],['D1可观测小转大结构','earlySmall',.165],['D2可观测小转大斜率','smallSlope',.145],
        ['D1～当前Dn归一化斜率','dnSmallShape',.12],['小转大全程日环比','recentDailySlope',.30],
      ],
      direct_progress:[
        ['产品档位','tier',.03],['发布类型','node',.03],['发布星期','weekday',.02],
        ['发布时段','period',.02],['首销天数','days',.04],['D1可观测直接大结构','earlyDirect',.165],
        ['D2可观测直接大斜率','directSlope',.145],['D1～当前Dn归一化斜率','dnDirectShape',.12],
        ['直接大定全程日环比','recentDailySlope',.30],
      ],
      conversion:[
        ['产品档位','tier',.04],['能源类型','energy',.02],['首销天数','days',.02],
        ['总小订量级','size',.05],['D1可观测小转大结构','earlySmall',.165],['D2可观测小转大斜率','smallSlope',.145],
        ['同期累计小订转化率','cumulativeConversion',.20],['D1～当前Dn归一化斜率','dnSmallShape',.05],
        ['早期退订质量','earlyCancel',.03],['小转大全程日环比','recentDailySlope',.15],
      ],
      direct_share:[
        ['产品档位','tier',.03],['发布类型','node',.02],['发布时段','period',.02],
        ['首销天数','days',.03],['总小订量级','size',.06],['D1订单来源结构','earlyDirect',.165],
        ['D2订单来源斜率','directSlope',.145],['同期累计直接大定占比','cumulativeDirectShare',.20],
        ['D1～当前Dn归一化斜率','dnDirectShape',.05],['直接大定全程日环比','recentDailySlope',.15],
      ],
      lock:[
        ['产品档位','tier',.08],['能源类型','energy',.032],['首销天数','days',.048],
        ['总小订量级','size',.048],['早期退订质量','earlyCancel',.107],
        ['同期累计锁单率','cumulativeLock',.25],['同期累计留存大定率','cumulativeRetention',.155],
        ['总大定全程日环比','recentDailySlope',.15],
      ],
      daily:[
        ['产品档位','tier',.04],['首销天数','days',.19],['假期与调休结构','holiday',.13],
        ['发布星期','weekday',.04],['总大定全程日环比','recentDailySlope',.47],
      ],
      daily_slope:[
        ['产品档位','tier',.12],['首销天数','days',.16],['假期与调休结构','holiday',.12],
        ['真实日环比相似度','dailySlopeMatch',.39],['斜率曲线可用性','curve',.08],
      ],
      scale:[
        ['产品档位','tier',.32],['能源类型','energy',.08],['首销天数','days',.16],
        ['总小订量级','size',.31],
      ],
    };
    const slopeTasks={
      small_progress:['小转大','small_to_big','daily_small'], conversion:['小转大','small_to_big','daily_small'],
      direct_progress:['直接大定','direct','daily_direct'], direct_share:['直接大定','direct','daily_direct'],
      lock:['总大定','gross','daily_orders'], daily:['总大定','gross','daily_orders'],
    };
    const vehicleRules=window.ForecastMath.vehicleScoreRules;
    for(const specs of Object.values(scoreSpecs)){
      for(const {key,label,weight} of vehicleRules)specs.push([label,key,weight]);
    }
    const calendarByTarget=new WeakMap();
    function launchScoreCalendar(target){
      if(calendarByTarget.has(target))return calendarByTarget.get(target);
      const {factors}=bridgeSettings(root,'launch',0), byStart=new Map();
      const factor=(start,index)=>{
        if(!byStart.has(start))byStart.set(start,[]);
        const days=byStart.get(start);
        if(days[index]===undefined){
          const day=calendarType(start,index);
          days[index]=day.date?factors[day.type]:NaN;
        }
        return days[index];
      };
      const calendar={factor,series:new Map()};
      calendarByTarget.set(target,calendar);
      return calendar;
    }
    // Only the isolated backtest bundle supplies a different comparison rule.
    const launchPolicy='current';
    const previousLaunch=['previousLaunch','levels','adaptive'].includes(launchPolicy);
    const slopeEvidence=launchPolicy==='levels'
      ? window.ForecastMath.recentDailySlopeEvidence : window.ForecastMath.launchDailySlopeEvidence;
    function launchSlopeEvidence(target,item,task){
      const [,field,referenceField]=slopeTasks[task], {factor,series}=launchScoreCalendar(target);
      if(!series.has(field)){
        const current=actualSignals(target).days.map(row=>row[field]);
        const currentFactor=index=>factor(target.launchDate,index);
        const inputs={current,currentDays:target.days,currentFactor};
        const available=slopeEvidence({...inputs,reference:current,referenceDays:target.days,referenceFactor:currentFactor});
        series.set(field,{inputs,available,byItem:new WeakMap()});
      }
      const {inputs,available,byItem}=series.get(field);
      if(!item||!available)return available;
      if(!byItem.has(item)){
        const closedDays=Math.max(0,dayIndexForDate(item.launch_date,launchScoreCutoff()));
        const reference=(item[referenceField]||[]).slice(0,closedDays);
        byItem.set(item,slopeEvidence({...inputs,reference,referenceDays:item.days,referenceFactor:index=>factor(item.launch_date,index)}));
      }
      return byItem.get(item);
    }
    if(typeof sandboxWeights==='function'){
      for(const [task,specs] of Object.entries(scoreSpecs)){
        const weights=sandboxWeights('launch.'+task,Object.fromEntries(specs.map(([,key,w])=>[key,w])),Object.fromEntries(specs.map(([label,key])=>[key,label])));
        for(const spec of specs)spec[2]=weights[spec[1]];
      }
    }
    if(previousLaunch){
      // Use the original publication if it still exists. On a newer publication
      // the previous policy splits the same budget in the original 12:43.5 ratio.
      const task='launch.lock';
      const saved=typeof publishedWeights==='object'?publishedWeights.groups?.[task]:null;
      const fields=new Set(['cumulativeLock','cumulativeRetention','recentDailySlope']);
      const budget=scoreSpecs.lock.reduce((sum,[,key,w])=>sum+(fields.has(key)?w:0),0);
      const configured=saved?.lock+saved?.recentDailySlope;
      const share=configured>0?saved.lock/configured:12/55.5;
      const others=scoreSpecs.lock.filter(([,key])=>!fields.has(key));
      others.splice(5,0,['锁单留存数据','lock',budget*share],['总大定全程日环比','recentDailySlope',budget*(1-share)]);
      scoreSpecs.lock=others;
    }
    const outcomeKeys={cumulativeLock:'lock',cumulativeRetention:'net'};
    // The stage mask depends on this vehicle's observations, never on candidate coverage.
    const byScoreTarget=new WeakMap();
    const levelKeyFor=task=>({conversion:'cumulativeConversion',direct_share:'cumulativeDirectShare'})[task];
    const scoreWindow=(task,target)=>{
      const signals=actualSignals(target);
      if(!byScoreTarget.has(signals))byScoreTarget.set(signals,new Map());
      const windows=byScoreTarget.get(signals);
      if(windows.has(task))return windows.get(task);
      const {days,d1,d2}=signals;
      const small=task==='small_progress'||task==='conversion';
      const direct=task==='direct_progress'||task==='direct_share';
      const unavailable=new Set();
      for(const key of ['tier','energy','node','period','weekday']){
        if(!window.ForecastMath.isKnownAttribute(target[key]))unavailable.add(key);
      }
      if(!(observed(target.small)>0))unavailable.add('size');
      if(![d1,d2].some(row=>Number.isFinite(ratio(row?.daily_cancel,target.small))))unavailable.add('earlyCancel');
      if(days.length<3)unavailable.add('dailySlopeMatch');
      const slope=slopeTasks[task]?launchSlopeEvidence(target,null,task):null;
      const strength=slope?.strength??(slope?1:0);
      if(!strength)unavailable.add('recentDailySlope');
      const levelKey=levelKeyFor(task);
      let level=NaN;
      if(small||direct){
        const field=small?'small_to_big':'direct';
        const first=observed(d1?.[field]),second=observed(d2?.[field]);
        if(!Number.isFinite(ratio(first,d1?.gross))&&!(small&&Number.isFinite(ratio(first,target.small))))
          unavailable.add(small?'earlySmall':'earlyDirect');
        if(!Number.isFinite(ratio(second,d2?.gross))&&!(first+second>0))
          unavailable.add(small?'smallSlope':'directSlope');
        const orders=days.map(row=>observed(row[field]));
        if(days.length<3||!(orders.reduce((total,v)=>total+v,0)>0))unavailable.add(small?'dnSmallShape':'dnDirectShape');
        if(levelKey){
          level=window.ForecastMath.launchCumulativeRate(days.length,orders,small?target.small:days.map(row=>row.gross));
          if(!Number.isFinite(level))unavailable.add(levelKey);
        }
      }
      const outcomes={};
      if(!previousLaunch){
        // Only the target defines the scoring budget. A missing attribute on a
        // reference may reduce coverage, never the denominator of that reference.
        const attributes=window.ForecastMath.vehicleMatch(target,target).parts;
        for(const key of ['series','price'])if(!attributes.some(p=>p.key===key))unavailable.add(key);
        if(!(target.days>0))unavailable.add('days');
        if((task==='daily'||task==='daily_slope')&&!calendarProfile(target.launchDate,target.days).valid)unavailable.add('holiday');
        if(task==='lock'){
          const gross=days.map(row=>row.gross);
          for(const [key,field] of Object.entries(outcomeKeys)){
            const value=window.ForecastMath.launchOutcomeRate(days.length,days.map(row=>row[field]),gross);
            if(!Number.isFinite(value))unavailable.add(key);
            else outcomes[key]=value;
          }
        }
      }
      const levelStrength=['levels','adaptive'].includes(launchPolicy) ? .25+.75*strength : 1;
      const visible=(scoreSpecs[task]||[]).filter(([,key])=>!unavailable.has(key)).map(([label,key,weight])=>{
        const multiplier=key==='recentDailySlope'?strength:key===levelKey?levelStrength:1;
        return [label,key,weight*multiplier];
      });
      const specs=launchPolicy==='current'&&(small||direct)
        ? window.ForecastMath.adjustLaunchWeights(visible,days.length,strength) : visible;
      const result={specs,level,strength,outcomes};
      windows.set(task,result);
      return result;
    };
    const scoreSpecsForStage=(task,stage,target)=>{
      if(stage==='before'&&['small_progress','direct_progress'].includes(task))return [];
      if(task==='hourly')return scoreSpecs.hourly;
      return scoreWindow(task,target).specs;
    };
    const scoreRuleText={
      ...Object.fromEntries(vehicleRules.map(rule=>[rule.key,rule.rule])),
      tier:'产品档位完全一致100%；同为SUV、MPV或轿车95%；档位关键词相近68%；其他40%。',
      energy:'按能源类型集合比较。得分为55%加上45%乘以交并比，能源顺序不影响评分。',
      node:'发布类型完全一致100%；其他类型62%。',
      weekday:'发布星期一致100%；不一致45%。',
      release_hour:'发布时间越接近越相似：1−小时差/12；优先采用表格时段，留白才用D1首个正数订单小时。',hour_slope:'在共同已观测窗口内，逐小时新增量各自归一后比较，不使用D1绝对量。',hour_progress:'在共同已观测窗口内，比较各小时累计量占该窗口总量的比例，不使用预测全天量作分母。',period:'发布时段一致100%；不一致50%，未维护时跳过。',
      days:'1−|两车首销天数差|÷max(当前首销天数,35)，最低为0%。',
      size:'min(两车总小订)÷max(两车总小订)；当前小订未结束时采用有效小订预测终值并标注；尚无预测终值时跳过规模项，继续按其他有效证据推荐。',
      holiday:'假期天数相似度×50%＋前14日日期类型一致率×35%＋调休工作日相似度×15%。',
      earlySmall:'比较D1小转大/总小订、D1小转大/D1大定，最小阈值分别为2、5个百分点，两个相似度取平均。',
      smallSlope:'比较D2小转大/D2大定、D2/D1小转大、D1小转大占前两日，最小阈值分别为5、10、10个百分点，跨日项先剔除日历影响，三个相似度取平均。',
      cumulativeConversion:'D3 起比较同期累计小转大量占总小订量的比例。小订未结束时用当时有效的小订预测。异长首销保留前两天和末两天，中段按周期进度对齐。',
      cumulativeDirectShare:'D3 起将参考车的累计直接大定、累计总大定对齐到同一周期位置，再比较两者之比。最小阈值为3个百分点。',
      recentDailySlope:'各自剔除日历影响，从 D3/D2 起比较完整日环比，末两日按距结束天数对齐。最近三组权重加倍。有效组数从一组增至三组时，权重由三分之一增至全额。',
      dailySlopeMatch:'至少2个有效日环比（通常需3个完整真实日）；双方逐日大定先剔除日历影响，再比较当天÷前一天−1。按10个百分点最小阈值计算相似度并取平均，预测日、缺失日及前一天为0的比值不计。',
      dnSmallShape:'至少3个完整真实日；双方日量先剔除日历影响，异长周期对齐中段，累计小转大各自归一到当前Dn=100%，按5个百分点最小阈值逐日比较（末日固定100%不计），再取平均。',
      earlyDirect:'比较D1直接大定/D1大定，按3个百分点最小阈值计算相似度。',
      directSlope:'比较D2直接大/D2大定、D2/D1直接大、D1直接大占前两日，最小阈值分别为3、10、10个百分点，跨日项先剔除日历影响，三个相似度取平均。',
      dnDirectShape:'至少3个完整真实日；双方日量先剔除日历影响，异长周期对齐中段，累计直接大定各自归一到当前Dn=100%，按5个百分点最小阈值逐日比较（末日固定100%不计），再取平均。',
      earlyCancel:'双方均按首销D1、D2当日退订及两日合计÷总小订比较，不含首销前退订；缺失值不参与。最小阈值分别为2、2、3个百分点，有效相似度取平均。',
      curve:'历史曲线存在且可用100%；缺失35%。',
      cumulativeLock:'截至同一收盘日序，比较累计交车锁单量占累计总大定量的比例。锁单不代表交付。',
      cumulativeRetention:'截至同一收盘日序，比较累计留存大定量占累计总大定量的比例。',
    };
    const scoreRuleFor=(key,task)=>key==='curve'&&task==='daily_slope'?'至少有一个有效相邻日比值100%；否则35%。':key==='curve'&&task==='hourly'?'D1分时累计曲线存在且可用100%；缺失35%。':key==='curve'&&task==='daily'?'到天大定曲线存在且可用100%；缺失35%。':scoreRuleText[key]||'采用当前任务配置的标准化相似度规则。';
    const dynamicEvidence={
      small_progress:['earlySmall','smallSlope','dnSmallShape','recentDailySlope'],
      direct_progress:['earlyDirect','directSlope','dnDirectShape','recentDailySlope'],
      conversion:['earlySmall','smallSlope','dnSmallShape','recentDailySlope','cumulativeConversion'],
      direct_share:['earlyDirect','directSlope','dnDirectShape','recentDailySlope','cumulativeDirectShare'],
    };
    const scoreMissingRule=(key,task)=>task==='hourly'?'任一侧缺失时不计分':
      key==='curve'?'无有效日环比时按35%计分':'本车未形成时跳过。参考车缺项计中性分，不计有效证据。';
    const scoreParts=(item,task,target,specs=scoreSpecs[task]||[])=>{
      if(!specs.length||!item||sameModel(item.model,target.name))return [];
      if(task==='hourly'){
        if(!(item.hourly_curve||[]).some(Number))return [];
        const hours=(actualForTarget(target)?.hourly_days||[]).find(row=>row.date===target.launchDate)?.hours||[];
        const start=window.ForecastMath.releaseHourForTarget(target,'launch',hours);
        const hourly={...item,...window.ForecastMath.launchHourlyItem(item)};
        const observation={target,hours:hours.map(row=>({hour:row.hour,orders:row.gross})),startHour:start};
        const result=window.ForecastMath.smallHourlyReferenceScore(hourly,observation);
        return result.parts.map(part=>{
          const spec=specs.find(row=>row[1]===part.key);
          return {...part,weight:spec?.[2]??part.weight,label:spec?.[0]||part.key,
            current:part.current||'当前D1真实观测窗口',reference:part.reference||part.evidence};
        });
      }
      const signals=actualSignals(target),known=window.ForecastMath.isKnownAttribute,words=['旗舰','豪华','大型','中大型','中型','MPV','SUV','轿车'].filter(word=>String(target.tier||'').includes(word)),itemTier=String(item.tier||''),exactBody=['MPV','SUV','轿车'].some(word=>String(target.tier||'').includes(word)&&itemTier.includes(word));
      const values={tier:known(target.tier)&&known(itemTier)?(target.tier.replace(/\s/g,'')===itemTier.replace(/\s/g,'')?1:exactBody?.95:words.some(word=>itemTier.includes(word))?.68:.4):NaN,energy:window.ForecastMath.energySimilarity(target.energy,item.energy),node:known(target.node)&&known(item.node)?(target.node===item.node?1:.62):NaN,days:Number(target.days)>0&&Number(item.days)>0?Math.max(0,1-Math.abs(Number(item.days)-target.days)/Math.max(target.days,35)):NaN,weekday:known(target.weekday)&&known(item.launch_weekday)?(target.weekday===item.launch_weekday?1:.45):NaN,period:known(target.period)&&known(item.launch_period)?(target.period===item.launch_period?1:.5):NaN,size:target.small>0&&Number(item.small)>0?Math.min(target.small,Number(item.small))/Math.max(target.small,Number(item.small)):NaN,holiday:NaN};
      const targetCalendar=calendarProfile(target.launchDate,target.days),itemCalendar=calendarProfile(item.launch_date,item.days);values.holiday=calendarSimilarity(targetCalendar,itemCalendar);
      const d1=signals.d1,d2=signals.d2,targetD1SmallRate=ratio(d1?.small_to_big,target.small),itemD1SmallRate=ratio(item.d1_small,item.small),targetD1SmallShare=ratio(d1?.small_to_big,d1?.gross),targetD2SmallShare=ratio(d2?.small_to_big,d2?.gross),targetD1DirectShare=ratio(d1?.direct,d1?.gross),targetD2DirectShare=ratio(d2?.direct,d2?.gross);
      const {factor}=launchScoreCalendar(target);
      const referenceClosedDays=Math.max(0,Math.min(Number(item.days)||0,dayIndexForDate(item.launch_date,launchScoreCutoff())));
      const currentD1=factor(target.launchDate,0),currentD2=factor(target.launchDate,1);
      const refD1=factor(item.launch_date,0),refD2=factor(item.launch_date,1);
      const adjustedChange=(first,second)=>ratio(observed(second)/currentD2,observed(first)/currentD1);
      const adjustedFirstShare=(first,second)=>ratio(observed(first)/currentD1,observed(first)/currentD1+observed(second)/currentD2);
      const referenceFirstShare=value=>{
        const share=observed(value);
        return share<=1?ratio(share/refD1,share/refD1+(1-share)/refD2):NaN;
      };
      const targetSmallD2D1=adjustedChange(d1?.small_to_big,d2?.small_to_big),targetSmallD1D12=adjustedFirstShare(d1?.small_to_big,d2?.small_to_big);
      const targetDirectD2D1=adjustedChange(d1?.direct,d2?.direct),targetDirectD1D12=adjustedFirstShare(d1?.direct,d2?.direct);
      const refSmallD2D1=observed(item.small_d2_d1)*refD1/refD2,refSmallD1D12=referenceFirstShare(item.small_d1_d12);
      const refDirectD2D1=observed(item.direct_d2_d1)*refD1/refD2,refDirectD1D12=referenceFirstShare(item.direct_d1_d12);
      const targetD1CancelRate=ratio(d1?.daily_cancel,target.small),targetD2CancelRate=ratio(d2?.daily_cancel,target.small),targetD12CancelRate=ratio(observed(d1?.daily_cancel)+observed(d2?.daily_cancel),target.small);
      values.earlySmall=d1&&item.d1_valid!==false?averageCloseness([[targetD1SmallRate,itemD1SmallRate,.02],[targetD1SmallShare,observed(item.d1_small_share),.05]]):NaN;
      values.smallSlope=d2&&referenceClosedDays>=2&&item.d1_valid!==false&&item.d2_valid!==false&&item.d12_valid!==false?averageCloseness([[targetD2SmallShare,observed(item.d2_small_share),.05],[targetSmallD2D1,refSmallD2D1,.1],[targetSmallD1D12,refSmallD1D12,.1]]):NaN;
      values.earlyDirect=d1&&item.d1_valid!==false?closeness(targetD1DirectShare,observed(item.d1_direct_share),.03):NaN;
      values.directSlope=d2&&referenceClosedDays>=2&&item.d1_valid!==false&&item.d2_valid!==false&&item.d12_valid!==false?averageCloseness([[targetD2DirectShare,observed(item.d2_direct_share),.03],[targetDirectD2D1,refDirectD2D1,.1],[targetDirectD1D12,refDirectD1D12,.1]]):NaN;
      values.earlyCancel=d1?averageCloseness([[targetD1CancelRate,observed(item.d1_cancel_rate),.02],[targetD2CancelRate,observed(item.d2_cancel_rate),.02],[targetD12CancelRate,observed(item.d12_cancel_rate),.03]]):NaN;
      const adjustedSeries=(values,start)=>values.map((value,i)=>observed(value)/factor(start,i));
      const sourceDays=Number(item.days),targetDays=Number(target.days);
      const resampled=!previousLaunch&&sourceDays!==targetDays;
      const closedDays=item.terminal_available===false&&resampled?0:referenceClosedDays;
      const validPrefix=item.d1_valid!==false&&item.d2_valid!==false&&item.d12_valid!==false;
      const adjustedShape=(field,referenceField)=>{
        const current=signals.days.map(row=>row[field]);
        if(previousLaunch){
          const count=Math.min(current.length,referenceClosedDays);
          return curveShapeCloseness(adjustedSeries(current.slice(0,count),target.launchDate),
            adjustedSeries((item[referenceField]||[]).slice(0,count),item.launch_date));
        }
        if(!validPrefix)return NaN;
        const length=resampled?sourceDays:current.length;
        if(!(closedDays>=length))return NaN;
        const daily=adjustedSeries((item[referenceField]||[]).slice(0,length),item.launch_date);
        const aligned=window.ForecastMath.alignedLaunchDaily(daily,sourceDays,targetDays,current.length,closedDays);
        return curveShapeCloseness(adjustedSeries(current,target.launchDate),aligned);
      };
      if(specs.some(([,key])=>key==='dnSmallShape'))values.dnSmallShape=adjustedShape('small_to_big','daily_small');
      if(specs.some(([,key])=>key==='dnDirectShape'))values.dnDirectShape=adjustedShape('direct','daily_direct');
      const recent=specs.some(([,key])=>key==='recentDailySlope')?launchSlopeEvidence(target,item,task):null;
      values.recentDailySlope=recent?.value??NaN;
      const curve=task==='daily_slope'&&window.ForecastMath.dailySlope(observedDailyPrefix(item.daily_orders||[])).some(Number.isFinite);
      const lockData=previousLaunch&&task==='lock'?['net_rate','lock_rate'].filter(field=>Number.isFinite(window.ForecastMath.referenceParameter([{item,weight:1}],field).value)).length/2:NaN;
      if(task==='daily_slope'){
        const current=window.ForecastMath.dailySlope(adjustedSeries(signals.days.map(row=>row.gross),target.launchDate));
        const reference=window.ForecastMath.dailySlope(adjustedSeries(observedDailyPrefix(item.daily_orders||[]).slice(0,referenceClosedDays),item.launch_date));
        const scores=current.map((value,i)=>closeness(value,reference[i],.1)).filter(Number.isFinite);
        values.dailySlopeMatch=scores.length>=2?scores.reduce((a,b)=>a+b,0)/scores.length:NaN;
      }
      values.curve=curve?1:.35;
      values.lock=lockData;
      const curveDetail=curve?'完整':'缺失';
      const calendarText=profile=>`${profile.holidays||0}天假期 / ${profile.weekends||0}天周末 / ${profile.adjusted_workdays||0}天调休工作日${profile.holiday_names?.length?`（${profile.holiday_names.join('、')}）`:''}`;
      const pairEvidence=(label,left,right)=>Number.isFinite(left)&&Number.isFinite(right)?`${label} ${(left*100).toFixed(1)}% ↔ ${(right*100).toFixed(1)}%`:'';
      const evidenceList=(...items)=>items.filter(Boolean).join('；');
      const percentValue=(label,value)=>Number.isFinite(value)?`${label} ${(value*100).toFixed(1)}%`:'';
      const shapeDay=signals.days.length,evidence={recentDailySlope:recent?.evidence,dailySlopeMatch:Number.isFinite(values.dailySlopeMatch)?`仅比较D1～D${shapeDay}已结束真实日，剔除日历影响后相似度${(values.dailySlopeMatch*100).toFixed(1)}%`:'至少需要2个有效真实日环比；预测值不参与',tier:`${target.tier||'未维护'} ↔ ${item.tier||'未维护'}`,energy:`${target.energy||'未维护'} ↔ ${item.energy||'未维护'}`,node:`${target.node||'未维护'} ↔ ${item.node||'未维护'}`,days:`${target.days}天 ↔ ${item.days||0}天`,weekday:`${target.weekday} ↔ ${item.launch_weekday||'未维护'}`,period:`${target.period} ↔ ${item.launch_period||'未维护'}`,size:`${fmt(target.small)} ↔ ${fmt(item.small)}`,holiday:`${calendarText(targetCalendar)} ↔ ${calendarText(itemCalendar)}（系统识别）`,earlySmall:d1&&item.d1_valid!==false?evidenceList(pairEvidence('D1小转大/总小订',targetD1SmallRate,itemD1SmallRate),pairEvidence('D1小转大/D1大定',targetD1SmallShare,observed(item.d1_small_share))):'D1未结束或参考D1口径异常，暂不评分',smallSlope:Number.isFinite(values.smallSlope)?evidenceList(pairEvidence('D2小转大/D2大定',targetD2SmallShare,observed(item.d2_small_share)),pairEvidence('D2/D1小转大',targetSmallD2D1,refSmallD2D1),pairEvidence('D1小转大占前两日',targetSmallD1D12,refSmallD1D12)):'D2未结束或参考D1/D2口径异常，暂不评分',earlyDirect:d1&&item.d1_valid!==false?pairEvidence('D1直接大/D1大定',targetD1DirectShare,observed(item.d1_direct_share)):'D1未结束或参考D1口径异常，暂不评分',directSlope:Number.isFinite(values.directSlope)?evidenceList(pairEvidence('D2直接大/D2大定',targetD2DirectShare,observed(item.d2_direct_share)),pairEvidence('D2/D1直接大',targetDirectD2D1,refDirectD2D1),pairEvidence('D1直接大占前两日',targetDirectD1D12,refDirectD1D12)):'D2未结束或参考D1/D2口径异常，暂不评分',dnSmallShape:Number.isFinite(values.dnSmallShape)?`当前与历史D1～D${shapeDay}累计小转大各自归一到D${shapeDay}=100%后比较，形状相似度${(values.dnSmallShape*100).toFixed(1)}%`:`至少需要3个完整真实日`,dnDirectShape:Number.isFinite(values.dnDirectShape)?`当前与历史D1～D${shapeDay}累计直接大定各自归一到D${shapeDay}=100%后比较，形状相似度${(values.dnDirectShape*100).toFixed(1)}%`:`至少需要3个完整真实日`,earlyCancel:Number.isFinite(values.earlyCancel)?evidenceList(pairEvidence('D1退订率',targetD1CancelRate,observed(item.d1_cancel_rate)),pairEvidence('D2单日退订率',targetD2CancelRate,observed(item.d2_cancel_rate)),pairEvidence('D1+D2累计退订率',targetD12CancelRate,observed(item.d12_cancel_rate))):'当前无可用早期退订数据，暂不评分',curve:curveDetail,lock:`${Math.round(lockData*2)}/2项可用（留存大定率、大定到锁单率）`};
      const referenceWindow=resampled?`${sourceDays}天→${targetDays}天 · 对齐至D${shapeDay}`:`D1～D${shapeDay}`;
      const comparison={
        recentDailySlope:recent,
        dailySlopeMatch:{current:`D1～D${shapeDay}已结束真实日环比`,reference:'历史对应日环比（剔除日历影响）'},
        tier:{current:target.tier||'未维护',reference:item.tier||'未维护'},energy:{current:target.energy||'未维护',reference:item.energy||'未维护'},node:{current:target.node||'未维护',reference:item.node||'未维护'},days:{current:`${target.days}天`,reference:`${item.days||0}天`},weekday:{current:target.weekday||'未维护',reference:item.launch_weekday||'未维护'},period:{current:target.period||'未维护',reference:item.launch_period||'未维护'},size:{current:fmt(target.small)+(target.smallEstimated?'（小订预测）':''),reference:fmt(item.small)},holiday:{current:calendarText(targetCalendar),reference:calendarText(itemCalendar)},
        earlySmall:{current:evidenceList(percentValue('D1小转大/总小订',targetD1SmallRate),percentValue('D1小转大/D1大定',targetD1SmallShare)),reference:evidenceList(percentValue('D1小转大/总小订',itemD1SmallRate),percentValue('D1小转大/D1大定',observed(item.d1_small_share)))},
        smallSlope:{current:evidenceList(percentValue('D2小转大/D2大定',targetD2SmallShare),percentValue('D2/D1小转大',targetSmallD2D1),percentValue('D1占前两日',targetSmallD1D12)),reference:evidenceList(percentValue('D2小转大/D2大定',observed(item.d2_small_share)),percentValue('D2/D1小转大',refSmallD2D1),percentValue('D1占前两日',refSmallD1D12))},
        earlyDirect:{current:percentValue('D1直接大/D1大定',targetD1DirectShare),reference:percentValue('D1直接大/D1大定',observed(item.d1_direct_share))},
        directSlope:{current:evidenceList(percentValue('D2直接大/D2大定',targetD2DirectShare),percentValue('D2/D1直接大',targetDirectD2D1),percentValue('D1占前两日',targetDirectD1D12)),reference:evidenceList(percentValue('D2直接大/D2大定',observed(item.d2_direct_share)),percentValue('D2/D1直接大',refDirectD2D1),percentValue('D1占前两日',refDirectD1D12))},
        dnSmallShape:{current:`D1～D${shapeDay}真实累计曲线`,reference:`${referenceWindow}历史累计曲线`},dnDirectShape:{current:`D1～D${shapeDay}真实累计曲线`,reference:`${referenceWindow}历史累计曲线`},
        earlyCancel:{current:evidenceList(percentValue('D1退订率',targetD1CancelRate),percentValue('D2退订率',targetD2CancelRate),percentValue('D1+D2退订率',targetD12CancelRate)),reference:evidenceList(percentValue('D1退订率',observed(item.d1_cancel_rate)),percentValue('D2退订率',observed(item.d2_cancel_rate)),percentValue('D1+D2退订率',observed(item.d12_cancel_rate)))},
        curve:{current:'历史日环比',reference:curveDetail},lock:{current:'留存大定率、大定到锁单率',reference:`${Math.round(lockData*2)}/2项可用`},
      };
      const levelKey=levelKeyFor(task);
      if(levelKey&&specs.some(([,key])=>key===levelKey)){
        const conversion=task==='conversion',current=scoreWindow(task,target).level;
        const series=conversion?item.daily_small:item.daily_direct;
        const denominator=conversion?item.small:item.daily_orders||[];
        let reference=NaN;
        if(validPrefix){
          if(!previousLaunch){
            reference=window.ForecastMath.alignedLaunchRate(shapeDay,series,denominator,sourceDays,targetDays,closedDays);
          }else if(referenceClosedDays>=shapeDay){
            reference=window.ForecastMath.launchCumulativeRate(shapeDay,series,denominator);
          }
        }
        const windowLabel='D1～D'+shapeDay;
        values[levelKey]=closeness(current,reference,conversion ? .02 : .03);
        comparison[levelKey]={
          current:percentValue(windowLabel,current)+(conversion&&target.smallEstimated?'（总小订为预测值）':''),
          reference:percentValue(referenceWindow,reference)
        };
        evidence[levelKey]=pairEvidence(windowLabel,current,reference);
      }
      if(task==='lock'&&!previousLaunch){
        // Retention and lock-in are own-age cumulative ratios, never small-order
        // cancellations or final percentages substituted for earlier snapshots.
        const {outcomes}=scoreWindow(task,target);
        for(const [key,field] of Object.entries(outcomeKeys)){
          const current=outcomes[key];
          if(!Number.isFinite(current)||referenceClosedDays<shapeDay)continue;
          const reference=window.ForecastMath.launchOutcomeRate(shapeDay,item['daily_'+field],item.daily_orders);
          if(!Number.isFinite(reference))continue;
          values[key]=closeness(current,reference,.05);
          const label='D1～D'+shapeDay;
          comparison[key]={current:percentValue(label,current),reference:percentValue(label,reference)};
          evidence[key]=pairEvidence(label,current,reference);
        }
      }
      for(const part of window.ForecastMath.vehicleMatch(target,item).parts){
        values[part.key]=part.value;
        comparison[part.key]=part;
        evidence[part.key]=part.evidence;
      }
      return specs.map(([label,key,weight])=>{
        if(key==='recentDailySlope'&&recent?.strength){
          const strength=scoreWindow(task,target).strength;
          if(strength>recent.strength)weight*=recent.strength/strength;
        }
        return {label:key==='size'&&target.smallEstimated?label+'（小订预测）':label,key,weight,
          value:Number(values[key]),evidence:evidence[key],current:comparison[key]?.current||'数据不足',
          reference:comparison[key]?.reference||'数据不足'};
      }).filter(part=>Number.isFinite(part.value));
    };
    const scoreSummary=(item,task,target)=>{
      const stage=['conversion','direct_share','lock'].includes(task)&&!actualSignals(target).d1
        ? 'before' : absoluteStage(target).key;
      const specs=scoreSpecsForStage(task,stage,target);
      const rawParts=scoreParts(item,task,target,specs);
      const keys=dynamicEvidence[task];
      const signals=keys?specs.filter(([,key,w])=>w>0&&keys.includes(key)):[];
      if(!previousLaunch&&task!=='hourly'){
        const budget=specs.reduce((sum,[,,weight])=>sum+weight,0);
        const result=window.ForecastMath.fixedWeightEvidence(rawParts,budget);
        const parts=result.parts.sort((a,b)=>b.contribution-a.contribution);
        const eligible=!signals.length||parts.some(p=>keys.includes(p.key));
        return {...result,score:result.effectiveWeight?result.score:-1,eligible,maximum:budget,
          text:parts.slice(0,3).map(part=>`${part.label}：${part.evidence}（贡献${part.contribution.toFixed(1)}分）`).join('；')};
      }
      // Intraday scoring and the pre-upgrade comparison keep their original scale.
      let missing=0;
      for(const [,key,weight] of signals){
        const present=rawParts.find(p=>p.key===key)?.weight||0;
        missing+=Math.max(0,weight-present);
      }
      const scored=window.ForecastMath.scoredEvidence(missing>0
        ? [...rawParts,{key:'missingSignal',weight:missing,value:.5}] : rawParts);
      const parts=scored.parts.filter(p=>p.key!=='missingSignal').sort((a,b)=>b.contribution-a.contribution);
      const neutralPoints=scored.parts.find(p=>p.key==='missingSignal')?.contribution||0;
      const eligible=!signals.length||parts.some(p=>keys.includes(p.key));
      const effectiveWeight=parts.reduce((sum,p)=>sum+p.weight,0);
      const hasPrice=rawParts.some(part=>part.key==='price');
      const configuredWeight=specs.reduce((sum,[,key,weight])=>sum+(key==='price'&&!hasPrice?0:weight),0);
      const coverage=configuredWeight?Math.min(1,effectiveWeight/configuredWeight):0;
      return {score:effectiveWeight?scored.score:-1,parts,effectiveWeight,configuredWeight,coverage,eligible,neutralPoints,
        text:parts.slice(0,3).map(part=>`${part.label}：${part.evidence}（贡献${part.contribution.toFixed(1)}分）`).join('；')};
    };
    const updateWeightSummary=card=>{const values=[...card.querySelectorAll('[data-forecast-ref-weight]')].map(input=>Math.max(Number(input.value||0),0)),total=values.reduce((a,b)=>a+b,0),node=card.querySelector('[data-forecast-weight-total]');if(node){node.textContent=Math.abs(total-100)<.01?'合计100%':`合计${total.toFixed(0)}% · 自动归一`;node.classList.toggle('warn',Math.abs(total-100)>=.01)}};
    const updatePickerCount=card=>{const node=card.querySelector('[data-forecast-picker-count]');if(node)node.textContent=`${card.querySelectorAll('[data-forecast-chart-ref]:checked').length}项`};
    const setChartSelection=(card,mode,brand='')=>{const primaryCard=card,primary=new Set([...(primaryCard?.querySelectorAll('[data-forecast-ref]')||[])].map(select=>select.value));card.querySelectorAll('[data-forecast-chart-ref]').forEach(input=>{input.checked=input.disabled?false:mode==='all'?true:mode==='none'?false:mode==='brand'?input.dataset.brand===brand:primary.has(input.value)});updatePickerCount(card)};
    const minimumScoreCoverage=.45;
    const scoredForTask=(task,target)=>{
      const rows=historyList.filter(item=>!sameModel(item.model,target.name))
        .map(item=>({item,summary:scoreSummary(item,task,target)})).filter(row=>row.summary.score>=0);
      if(task==='hourly'){
        const hours=(actualForTarget(target)?.hourly_days||[]).find(row=>row.date===target.launchDate)?.hours||[];
        const start=window.ForecastMath.releaseHourForTarget(target,'launch',hours);
        const distance=row=>window.ForecastMath.hourlyDistance(window.ForecastMath.launchHourlyItem(row.item),start);
        return rows.sort((a,b)=>distance(a)-distance(b)||b.summary.score-a.summary.score);
      }
      return rows.sort((a,b)=>b.summary.score-a.summary.score);
    };
    const scoreEligibility=(task,target,item,summary)=>{
      const unavailable=task==='daily' && dailyUnavailable(item,target.days);
      const eligible=!unavailable && summary.eligible!==false && summary.coverage>=(task==='hourly'?.2:minimumScoreCoverage)
        && (!['small_progress','direct_progress'].includes(task)||rebasedForecastCompletionCurve(item,task,target.days).some(Number.isFinite))
        && (!['conversion','direct_share','lock'].includes(task)||window.ForecastMath.referenceParameter([{item,weight:1}],task==='lock'?'lock_rate':task).used.length>0);
      return {eligible,unavailable};
    };
    const rankedForTask=(task,target,limit=historyList.length)=>scoredForTask(task,target).filter(({item,summary})=>scoreEligibility(task,target,item,summary).eligible).slice(0,limit);
    const renderScoreDashboard=target=>{
      // Build the scoring table only for the active view.
      if(state.forecastStage!=='launch'||state.forecastView!=='score')return;
      const node=root.querySelector('[data-forecast-score-dashboard]');if(!node)return;
      const taskList=data.tasks||[];
      if(!taskList.length){node.innerHTML='<div class="empty-image">暂无预测打分任务</div>';return}
      const {stage,stageInfo,d1}=actualSignals(target);
      const sections=[],rules=new Map();
      for(const task of taskList){
        const taskKey=task.key;
        const scored=scoredForTask(taskKey,target);
        const card=root.querySelector(`[data-forecast-task="${CSS.escape(taskKey)}"]`);
        const selectedRefs=[...(card?.querySelectorAll('[data-forecast-ref]')||[])].map(select=>select.value);
        const specs=scoreSpecsForStage(taskKey,['conversion','direct_share','lock'].includes(taskKey)&&!d1?'before':stageInfo.key,target);
        for(const [label,key,weight] of specs){
          const rule=scoreRuleFor(key,taskKey),id=JSON.stringify([key,label,rule,scoreMissingRule(key,taskKey)]);
          if(!rules.has(id))rules.set(id,{label,rule,missing:scoreMissingRule(key,taskKey),weights:[]});
          rules.get(id).weights.push(`${task.label} ${Math.round(weight*10000)/100}%`);
        }
        // Keep the same order as automatic selection, including hourly priority.
        const ordered=scored.map(row=>({...row,...scoreEligibility(taskKey,target,row.item,row.summary)}))
          .sort((a,b)=>Number(b.eligible)-Number(a.eligible));
        const candidates=ordered.slice(0,scoreCandidateLimit).map(({item,summary,eligible,unavailable})=>{
          const role=item.model===selectedRefs[0]?'主参考':item.model===selectedRefs[1]?'辅助参考':'';
          const quality=item.quality_status&&item.quality_status!=='通过'?[item.quality_status,item.quality_issues].filter(Boolean).join(' · '):'';
          return {name:item.model,role,eligible,score:summary.score,
            effectiveWeight:summary.effectiveWeight,configuredWeight:summary.configuredWeight,
            maximum:summary.maximum,neutralPoints:summary.neutralPoints,
            quality:[unavailable && '不参与分配 · '+unavailable,quality].filter(Boolean).join('；'),
            parts:new Map(summary.parts.map(part=>[part.key,part]))};
        });
        const configured=new Map((scoreSpecs[taskKey]||[]).map(([,key,w])=>[key,w]));
        const metrics=specs.map(([label,key,weight])=>({label,key,weight:`${Math.round(weight*10000)/100}%`,
          baseWeight:configured.get(key)!==weight?`${Math.round(configured.get(key)*10000)/100}%`:''}));
        const ranking=renderForecastRankingTable({title:task.label,metrics,candidates,targetName:target.name,
          weightLabel:'当期权重',empty:'暂无可比较的候选车型'});
        const purpose=task.purpose ? `<small>${esc(task.purpose)}</small>` : '';
        sections.push(`<section class="forecast-score-detail" data-launch-score-task="${esc(taskKey)}" tabindex="-1"><div class="forecast-score-section-head"><div><h4>${esc(task.label)}</h4>${weightButton('launch.'+taskKey)}${purpose}</div><span>TOP ${scoreCandidateLimit}</span></div>${ranking}</section>`);
      }
      const ruleRows=[...rules.values()].map(({label,weights,rule,missing})=>`<tr><td><b>${esc(label)}</b></td><td>${weights.map(esc).join(' · ')}</td><td>${esc(rule)}</td><td>${esc(missing)}</td></tr>`).join('');
      node.innerHTML=`<div class="forecast-score-page">${sections.join('')}<section class="forecast-score-methodology"><div class="forecast-score-formula"><h3>评分规则与缺失处理</h3><span>有效项贡献分＋缺项中性分</span><strong>= 有效总分</strong></div><p data-score-explanation>当前阶段 · <b>${esc(stage)}</b>。逐日满分为当期权重之和。D4 起，D1、D2 权重逐步转给累计比例、累计形状和全程日环比，D21 后保持稳定。自动推荐要求当期有效权重覆盖率达到45%，分时为20%。有可比进度或比例实绩时，至少匹配一项相应实绩。分时优先匹配开售小时。</p><div class="forecast-score-rule-box"><p class="forecast-score-similarity-formula">比例相似度为 1 − |当前值 − 历史值| ÷ max（|当前值|，|历史值|，该指标最小阈值），结果限制在0–100%。</p><div class="forecast-score-table forecast-score-rule-table"><table><thead><tr><th>评分指标</th><th>适用任务及当期权重</th><th>相似度计算规则</th><th>缺失处理</th></tr></thead><tbody>${ruleRows}</tbody></table></div></div></section></div>`;
    };
    root._renderLaunchScoreDashboard=()=>renderScoreDashboard(targetState());
    const refreshCardExplanation=(card,target)=>{
      const task=card.dataset.forecastTask,selected=[...card.querySelectorAll('[data-forecast-ref]')].slice(0,2).map(select=>history.get(select.value)||null),reason=card.querySelector('[data-forecast-ref-reason]');
      if(!reason)return;
      const summaries=selected.map(item=>item?scoreSummary(item,task,target):null),partMaps=summaries.map(summary=>new Map((summary?.parts||[]).map(part=>[part.key,part]))),rows=(scoreSpecs[task]||[]).map(([label,key])=>{const main=partMaps[0].get(key),aux=partMaps[1].get(key),current=main?.current||aux?.current;if(!main&&!aux)return '';const scores=`<span class="primary">主 ${main?Math.round(main.value*100)+'分':'—'}</span><span class="auxiliary">辅 ${aux?Math.round(aux.value*100)+'分':'—'}</span>`;return `<tr><td><b>${esc(label)}</b></td><td>${esc(current||'数据不足')}</td><td>${esc(main?.reference||'数据不足')}</td><td>${esc(aux?.reference||'数据不足')}</td><td><div class="forecast-ref-row-scores">${scores}</div></td></tr>`}).join('');
      if(!rows){reason.innerHTML='<div class="forecast-ref-comparison-empty">有效指标覆盖不足，当前没有可横向比较的打分参数；可人工选择参考车型</div>';return}
      const name=(item,fallback)=>item?.model||fallback,total=(summary,prefix,kind)=>`<span class="${kind}">${prefix} ${summary&&summary.score>=0?Math.round(summary.score*10000)/100+(summary.maximum?' / '+Math.round(summary.maximum*10000)/100:'')+'分':'—'}</span>`;
      reason.innerHTML=`<table><thead><tr><th>参与打分参数</th><th>当前 · ${esc(target.name)}</th><th>主参考 · ${esc(name(selected[0],'未选择'))}</th><th>辅助参考 · ${esc(name(selected[1],'未选择'))}</th><th>单项打分</th></tr></thead><tbody>${rows}</tbody><tfoot><tr><td><b>综合得分</b></td><td>—</td><td>${esc(name(selected[0],'未选择'))}</td><td>${esc(name(selected[1],'未选择'))}</td><td><div class="forecast-ref-row-scores">${total(summaries[0],'主','primary')}${total(summaries[1],'辅','auxiliary')}</div></td></tr></tfoot></table>`;
      if(['conversion','direct_share','lock'].includes(task)){
        const field=task==='lock'?'lock_rate':task, result=parameterReference(selected,field,task);
        const used=result.used.map(row=>`${row.item.model} ${(row.value*100).toFixed(1)}%（有效权重${(row.effectiveWeight*100).toFixed(0)}%）`);
        const omitted=result.excluded.map(row=>`${row.item.model}：最终比例缺失或口径异常，不参与加权`);
        reason.insertAdjacentHTML('beforeend',`<div class="forecast-ref-comparison-empty" data-forecast-parameter-note>${esc([...used,...omitted,Number.isFinite(result.value)?`系统推荐终值 ${(result.value*100).toFixed(1)}%`:'无有效终值参考，请人工维护参数'].join('；'))}</div>`);
      }
    };
    const refreshReferences=()=>{const target=targetState();root.querySelectorAll('[data-forecast-task]').forEach(card=>{const task=card.dataset.forecastTask,ranked=rankedForTask(task,target,3);card.querySelectorAll('[data-forecast-ref]').forEach((select,index)=>{[...select.options].forEach(option=>{const dailyReason=task==='daily'&&option.value?dailyUnavailable(history.get(option.value)||{},target.days):'';if(task==='daily'&&option.value){option.dataset.referenceLabel??=option.textContent;option.textContent=option.dataset.referenceLabel+(dailyReason?' · 不参与分配：'+dailyReason:'');option.title=dailyReason;}option.disabled=!!option.value&&(!!dailyReason||(sameModel(option.value,target.name)||(task==='hourly'&&!(history.get(option.value)?.hourly_curve||[]).some(Number))));if(task==='hourly'&&option.value){option.textContent=option.textContent.replace(/ · 无D1分时数据$/,'')+(!(history.get(option.value)?.hourly_curve||[]).some(Number)?' · 无D1分时数据':'')}});if(!root._forecastTouched?.has(forecastDraftControlKey(select))||select.selectedOptions[0]?.disabled)select.value=ranked[index]?.item.model||''});card.querySelectorAll('[data-forecast-chart-ref]').forEach(input=>{input.disabled=sameModel(input.value,target.name)||(task==='hourly'&&!(history.get(input.value)?.hourly_curve||[]).some(Number));if(task==='hourly'){const label=input.closest('label')?.querySelector('span');if(label)label.textContent=label.textContent.replace(/ · 无D1分时数据$/,'')+(!(history.get(input.value)?.hourly_curve||[]).some(Number)?' · 无D1分时数据':'')}input.closest('label')?.classList.toggle('disabled',input.disabled)});if(![...card.querySelectorAll('[data-forecast-chart-ref]')].some(control=>root._forecastTouched?.has(forecastDraftControlKey(control))))setChartSelection(card,'primary');syncReferenceWeights(root,target,card,ranked);updateWeightSummary(card);refreshCardExplanation(card,target)});renderForecastReferenceChartV2(root,data,history);renderScoreDashboard(target)};
    const suggestions=()=>{const refs=chosen();return {conversion:parameterReference(refs.conversion,'conversion','conversion',data.target.conversion).value,direct:parameterReference(refs.direct_share,'direct_share','direct_share',data.target.direct_share).value,lock:parameterReference(refs.lock,'lock_rate','lock',data.target.lock_rate).value}};
    const setEstimate=createForecastEstimateLogger(root);
    let manualOverride=false,progressOverride={small:false,direct:false};
    const parameterOverrides=new Set();
    const setOverride=(field,enabled=true)=>{if(enabled)parameterOverrides.add(field);else parameterOverrides.delete(field);manualOverride=parameterOverrides.size>0};
    const formatParameterRate=value=>Number.isFinite(value)?(value*100).toFixed(1)+'%':'未取得有效比例';
    const applySystemSuggestion=()=>{const value=suggestions();for(const field of ['conversion','direct','lock'])if(!parameterOverrides.has(field))root.querySelector(`[data-forecast-input="${field}"]`).value=Number.isFinite(value[field])?(value[field]*100).toFixed(1):'';};
    const progressEstimate=(items,field,day,targetDays,task)=>{const values=(items||[]).map((item,slot)=>{if(day===1&&item?.d1_valid===false)return {value:NaN,weight:0};if(day===2&&(item?.d2_valid===false||item?.d12_valid===false))return {value:NaN,weight:0};const adapted=rebasedForecastCompletion(item,field,day,targetDays);return {value:adapted.value,weight:slotWeight(slot,task)}}).filter(row=>Number.isFinite(row.value)&&row.value>0&&row.weight>0),total=values.reduce((sum,row)=>sum+row.weight,0),raw=total?values.reduce((sum,row)=>sum+row.value*row.weight,0)/total:NaN;return protectCompletion(raw)};
    const adaptationText=(items,field,targetDays)=>(items||[]).filter(Boolean).map(item=>{const curve=forecastReferenceCurve(item,field);return !window.ForecastMath.stretchCompletion(curve,targetDays).length?`${item.model}：曲线缺失或短周期不兼容`:`${item.model} ${curve.length}→${targetDays}天：保留头两天、尾两天各日占比，中间按比例拉伸`}).join('；');
    const historicalFactor=(item,index)=>{const meta=calendarType(item?.launch_date,index);return bridgeSettings(root,'launch',0).factors[meta.type]||1};
    const adaptedDailyOrders=(item,targetDays)=>window.ForecastMath.adaptLaunchDailyOrders(item,targetDays,todayIso());
    const dailyUnavailable=(item,targetDays)=>{const reference=window.ForecastMath.launchDailyReference(item,todayIso());return !reference.available?reference.reason:adaptedDailyOrders(item,targetDays).length?'':'完整首销曲线与目标周期不兼容'};
    const naturalDailyOrders=(item,targetDays)=>window.ForecastMath.adaptLaunchDailyOrders(item,targetDays,todayIso(),index=>historicalFactor(item,index));
    root._forecastDailyEvidence={adaptedDailyOrders,naturalDailyOrders,historicalFactor};
    root._forecastDailyEvidence.referenceStatus=item=>window.ForecastMath.launchDailyReference(item,todayIso());
    const recomposeSources=(rows,scenario,method,refs,target,anchor,pending)=>{
      const future=rows.filter(row=>!row.actual&&!row.partial).sort((a,b)=>a.index-b.index);
      if(!future.length||!scenario.small||!scenario.direct)return;
      const tasks=method==='progress'?['small_progress','direct_progress']:['conversion','direct_share'];
      const shapes=tasks.map((task,part)=>window.ForecastMath.launchComponentShape(
        (refs[task]||[]).map((item,slot)=>({item,weight:slotWeight(slot,task)})),
        part?'daily_direct':'daily_small',target.days,todayIso(),historicalFactor));
      const weights=bridgeSettings(root,'launch',pending.length).weights;
      const result=window.ForecastMath.splitLaunchSources({
        gross:future.map(row=>row.gross),baselineDirect:future.map(row=>row.direct),
        smallShape:shapes[0].length?future.map(row=>shapes[0][row.index]):[],
        directShape:shapes[1].length?future.map(row=>shapes[1][row.index]):[],
        smallTotal:scenario.small,directTotal:scenario.direct,
        mobility:future.map(row=>row.current_estimate?0:anchor?weights[pending.findIndex(day=>day.index===row.index)]:1)
      });
      future.forEach((row,i)=>{row.direct=result.direct[i];row.small_to_big=row.gross-row.direct});
      scenario.sourceMixWarnings=result.warnings;
      scenario.bridgeWarnings.push(...result.warnings);
    };
    const dailyShape=(refs,index,targetDays)=>{const values=(refs||[]).map((item,slot)=>{const orders=naturalDailyOrders(item,targetDays),first=Number(orders[0]||0),order=Number(orders[index]||0);return {value:first>0&&order>=0?order/first:NaN,weight:slotWeight(slot,'daily')}}).filter(row=>Number.isFinite(row.value)&&row.weight>0),total=values.reduce((sum,row)=>sum+row.weight,0);return total?values.reduce((sum,row)=>sum+row.value*row.weight,0)/total:genericDailyShape(index)};
    const dailyComponentShare=(items,index,field,fallback,task)=>{const values=(items||[]).map((item,slot)=>{const gross=window.ForecastMath.observedQuantity((item?.daily_orders||[])[index]),part=window.ForecastMath.observedQuantity((item?.[field]||[])[index]);return {value:gross>0&&part>=0&&part<=gross?part/gross:NaN,weight:slotWeight(slot,task)}}).filter(row=>Number.isFinite(row.value)&&row.weight>0),total=values.reduce((sum,row)=>sum+row.weight,0);return total?values.reduce((sum,row)=>sum+row.value*row.weight,0)/total:fallback};
    const hourlyCompletion=(refs,hour)=>{const values=(refs||[]).map((item,slot)=>({value:Number((item?.hourly_curve||[])[hour]),weight:slotWeight(slot,'hourly')})).filter(row=>Number.isFinite(row.value)&&row.value>0&&row.weight>0),total=values.reduce((sum,row)=>sum+row.weight,0);return total?Math.min(Math.max(values.reduce((sum,row)=>sum+row.value*row.weight,0)/total,.05),1):NaN};
    const distribute=distributeInteger;
    const setScenarioValues=(key,scenario,lockRate,available)=>{const set=(field,value,rate=false)=>{const node=root.querySelector(`[data-forecast-value="${key}-${field}"]`);if(node)node.textContent=available&&value!==null&&Number.isFinite(Number(value))?(rate?(Number(value)*100).toFixed(1):Math.round(value).toLocaleString('zh-CN')):'—'};set('small',scenario.small);set('direct',scenario.direct);set('conversion',scenario.conversion,true);set('share',scenario.share,true);set('gross',scenario.gross);set('lock',scenario.lock);const lockCard=root.querySelector(`[data-forecast-value="${key}-lock"]`)?.closest('.forecast-scenario-lock');if(lockCard){lockCard.querySelector('span').textContent='预计首销期锁单';lockCard.querySelector('small').textContent='按公共大定到锁单率换算';}const status=root.querySelector(`[data-forecast-method-status="${key}"]`);if(status)status.textContent=available?(scenario.adjusted?'原参数已被实际突破 · 按真实下限抬升':`大定到锁单率 ${formatParameterRate(lockRate)}`):'等待D1真实进度';['small','direct','gross'].forEach(field=>{const node=root.querySelector(`[data-forecast-kpi-note="${key}-${field}"]`);if(node)node.textContent=key==='progress'?(available?'真实累计量 ÷ 历史参考同期完成率':'D1结束后启用'):(scenario.adjusted?'KPI与未来剩余量已同步到真实下限':field==='gross'?'严格按转化参数公式':'采用人工确认参数')})};
    const renderScaleCheck=(target,scenarios)=>{const node=root.querySelector('[data-forecast-scale-check]');if(!node)return;if(target.hasSmall===false){node.innerHTML='<div class="empty-image">无小订阶段，不适用“大定／小订”量级校验；首销与平销按直接大定曲线预测。</div>';return}if(!(Number(target.small)>0)){node.innerHTML='<div class="empty-image">缺少经过字段级回退与一致性校验的总小订，暂不进行总体量级校验</div>';return}const rows=rankedForTask('scale',target,5).filter(row=>Number(row.item.small)>0&&Number(row.item.gross)>0).map(({item,summary})=>({item,score:summary.score,ratio:Number(item.gross)/Number(item.small),equivalent:target.small*Number(item.gross)/Number(item.small)}));if(!rows.length){node.innerHTML='<div class="empty-image">可比车型有效指标覆盖不足45%，暂不输出量级区间</div>';return}const low=Math.min(...rows.map(row=>row.equivalent)),high=Math.max(...rows.map(row=>row.equivalent)),center=rows.reduce((sum,row)=>sum+row.equivalent*row.score,0)/Math.max(rows.reduce((sum,row)=>sum+row.score,0),.001);const judgement=(label,value,available=true)=>{if(!available)return `<article><span>${label}</span><strong>等待D1</strong><small>方法一尚未形成终局</small></article>`;const gap=value<low?(value-low)/low:value>high?(value-high)/high:0,status=value<low?`低于区间${Math.abs(gap*100).toFixed(1)}%`:value>high?`高于区间${(gap*100).toFixed(1)}%`:'位于可比区间内';return `<article class="${gap?'warn':'ok'}"><span>${label}</span><strong>${fmt(value)}</strong><small>${status}</small></article>`};node.innerHTML=`<div class="forecast-scale-formula"><b>校验公式</b><span>可比大定 = 当前总小订 ×（历史传播名首销期大定 ÷ 历史传播名总小订）</span><span>参考区间取有效指标覆盖至少45%的前5个传播名；加权中心按匹配分归一计算。只预警，不修改结果。</span></div><div class="forecast-scale-summary"><article><span>可比区间</span><strong>${fmt(low)}–${fmt(high)}</strong><small>加权中心 ${fmt(center)}</small></article>${judgement('方法一预测',scenarios.progress.gross,scenarios.progress.available)}${judgement('方法二预测',scenarios.parameter.gross,scenarios.parameter.available)}</div><details><summary>查看量级校验对比表</summary><div class="forecast-score-table"><table><thead><tr><th>可比传播名</th><th>结构匹配分</th><th>历史总小订</th><th>历史大定</th><th>大定/小订</th><th>折算当前量级</th></tr></thead><tbody>${rows.map(row=>`<tr><td>${esc(row.item.model)}</td><td>${Math.round(row.score*100)}分</td><td>${fmt(row.item.small)}</td><td>${fmt(row.item.gross)}</td><td>${(row.ratio*100).toFixed(1)}%</td><td><b>${fmt(row.equivalent)}</b></td></tr>`).join('')}</tbody></table></div></details>`};
    const update=()=>{
      const smallInput=root.querySelector('[data-forecast-input="small"]'),smallResult=root._smallForecastResult,smallOngoing=targetState().hasSmall!==false&&(targetState().smallEndDate>=todayIso()||!!smallResult?.extensionEnd&&sameModel(smallResult.name,targetState().name));
      const linkSmall=smallOngoing&&smallResult&&sameModel(smallResult.name,targetState().name)&&smallResult.date===todayIso();
      if(linkSmall){smallInput.value=Number.isFinite(smallResult.total)&&smallResult.total>0?smallResult.total:0;root._smallForecastLinked=true;smallInput.readOnly=true;smallInput.title='来自当前小订预测；调整小订参考后自动更新';}
      else if(root._smallForecastLinked){smallInput.value=Number(actualForTarget(targetState())?.total_small||findTarget(targetState().name)?.small||0);root._smallForecastLinked=false;smallInput.readOnly=false;smallInput.title='';}
      const linkedSignature=linkSmall?String(smallResult.total):'';
      if(root._linkedSmallSignature!==linkedSignature){
        root._linkedSmallSignature=linkedSignature;
        const target=targetState();
        root.querySelectorAll('[data-forecast-task]').forEach(card=>{
          const ranked=rankedForTask(card.dataset.forecastTask,target,3);
          card.querySelectorAll('[data-forecast-ref]').forEach((select,index)=>{
            if(!select.value&&!root._forecastTouched?.has(forecastDraftControlKey(select))){
              select.value=ranked[index]?.item.model||'';
              const input=[...card.querySelectorAll('[data-forecast-chart-ref]')].find(input=>input.value===select.value);
              if(input)input.checked=true;
            }
          });
          syncReferenceWeights(root,target,card,ranked);
          updatePickerCount(card);refreshCardExplanation(card,target);
        });
        applySystemSuggestion();
      }
      const get=id=>Number(root.querySelector(`[data-forecast-input="${id}"]`)?.value||0),rate=id=>window.ForecastMath.observedRate(window.ForecastMath.weightedObserved([{value:root.querySelector(`[data-forecast-input="${id}"]`)?.value,weight:1}])/100),publishedTarget=targetState(),schedule=publishedTarget.schedule;
      const baseDays=schedule?.original_launch&&schedule.original_end?dayIndexForDate(schedule.original_launch,schedule.original_end)+1:0;
      const hasDelay=baseDays>0&&schedule?.launch_delay===publishedTarget.endDate&&baseDays<publishedTarget.days;
      const target=hasDelay?{...publishedTarget,days:baseDays,endDate:calendarType(publishedTarget.launchDate,baseDays-1).date}:publishedTarget;
      const stageInfo=absoluteStage(target),smallCount=window.ForecastMath.launchSmallInput(smallInput?.value),small=smallCount.value,baseConversion=rate('conversion'),baseShare=rate('direct'),lockRate=rate('lock'),refs=chosen(),actual=actualForTarget(target),today=todayIso();
      const extensionInput=root.querySelector('[data-forecast-input="extensionEnd"]'),extensionEnd=hasDelay?publishedTarget.endDate:extensionInput?.value||'';
      const extensionDays=extensionEnd&&stageInfo.end?dayIndexForDate(stageInfo.end,extensionEnd):0;
      const extensionInvalid=!!extensionEnd&&(!stageInfo.end||extensionDays<0||stageInfo.days+extensionDays>366);
      const extended=!!extensionEnd&&!extensionInvalid&&extensionDays>0;
      const extensionDateError=extensionInvalid?'首销延期截止须在原结束日及之后，且总窗口最多366天':'';
      if(extensionInput){
        extensionInput.min=stageInfo.end||'';
        extensionInput.max=calendarType(target.launchDate,365).date;
        extensionInput.setAttribute('aria-invalid',String(extensionInvalid));
        extensionInput.setCustomValidity(extensionDateError);
      }
      const displayStage=extended?window.ForecastMath.launchStage({...target,endDate:extensionEnd},today):stageInfo;
      const extensionSource=new Map();
      if(extended){
        // Only these separate dated facts may describe days beyond the maintained launch window.
        for(const row of [...actual?.launch_extension_days||[],...actual?.days||[]]){
          if(row.date<=stageInfo.end||row.date>extensionEnd||row.date>today)continue;
          const fact=extensionSource.get(row.date)||{date:row.date};
          for(const key of ['gross','small_to_big','direct','lock'])if(Number.isFinite(observed(row[key])))fact[key]=row[key];
          extensionSource.set(row.date,fact);
        }
      }
      const lockInput=root.querySelector('[data-forecast-input="lock"]'),lockHint=lockInput?.closest('.forecast-common-lock')?.querySelector('em');
      root._forecastDailyEvidence.targetFactor=index=>bridgeSettings(root,'launch',0).factors[calendarType(target.launchDate,index).type]||1;
      if(actual){target.selectedSource=actual.selected_source||'missing';target.selectedSourceLabel=actual.selected_source_label||'数据缺失';target.fieldSources=actual.field_sources||{};target.missingFields=actual.missing_fields||[];target.dataMissing=!!actual.data_missing;target.sourceLatestDate=actual.source_latest_date||''}
      const sourceButton=document.querySelector('[data-workspace-source]');if(sourceButton)sourceButton.onclick=()=>{
        let source=actual?.day_source||data.history_source;
        if(FORECAST_APP&&state.forecastStage==='small')source=Object.entries(actual?.small_daily_sources||{}).sort(([a],[b])=>b.localeCompare(a)).map(([,value])=>value).find(value=>typeof value==='string'?value.trim():value?.file&&value?.sheet)||data.small_order_source||source;
        if(FORECAST_APP&&state.forecastStage==='steady'){const steady=(data.steady_history||[]).find(item=>sameModel(item.generation||item.model,target.primaryGeneration||target.name));if(steady?.source_file&&steady?.source_sheet)source={file:steady.source_file,sheet:steady.source_sheet};}
        jumpToSource(source);
      };
      const timeSummary=(root._forecastToolbar || root).querySelector('[data-forecast-time-summary]');if(timeSummary){const stageNow=absoluteStage(target),generated=String(DATA.meta?.generated_at||'').replace('T',' ').slice(0,16);timeSummary.textContent=`判定日期${today}（数据生成于${generated||'未知'}）；小订窗口 ${target.smallStartDate||'未维护'} ~ ${target.smallEndDate||'未维护'}${smallResult?.extensionEnd>target.smallEndDate?'（延期至 '+smallResult.extensionEnd+'）':''}（${target.smallDateSourceLabel||'来源缺失'}）；首销窗口 ${target.launchDate||'未维护'} ~ ${stageNow.end||'未维护'}，共${target.days}天${extended?'（延期至 '+extensionEnd+'）':''}（${target.dateSourceLabel}）；平销自 ${withLaunchExtension(target,extended?extensionEnd:'').steadyStartDate||'缺失'} 起（${target.steadyDateSourceLabel||'来源缺失'}）`}
      refreshForecastHeaderBrief(root);
      const indexedDays=[...(actual?.days||[])].filter(row=>row.date&&row.date<=today).map(row=>({...row,index:dayIndexForDate(target.launchDate,row.date)})).filter(row=>row.index>=0&&row.index<target.days).sort((a,b)=>a.index-b.index),todayIndex=stageInfo.key==='active'?stageInfo.day-1:-1,todayRow=indexedDays.find(row=>row.index===todayIndex&&row.date===today),latestHourly=window.ForecastMath.asOfHourlyBucket((actual?.hourly_days||[]).find(row=>row.date===today),'gross',DATA.meta?.generated_at);
      let partial=stageInfo.key==='active'&&window.ForecastMath.usableHourlySnapshot(latestHourly,'gross')?{...latestHourly,index:todayIndex}:null;
      const fixed=indexedDays.filter(row=>row.date<today),calendarCompletedDays=stageInfo.key==='ended'?target.days:stageInfo.key==='active'?Math.max(stageInfo.day-1,0):0,actualIndexes=new Set(fixed.map(row=>row.index)),pastMissingIndexes=Array.from({length:calendarCompletedDays},(_,index)=>index).filter(index=>!actualIndexes.has(index)),historyComplete=pastMissingIndexes.length===0;
      const defaultSmallShare=target.hasSmall===false?0:Number.isFinite(baseShare)?Math.max(1-baseShare,0):.5,resolvedFixed=fixed.map(row=>target.hasSmall===false?({...row,small_to_big:row.small_to_big??0,direct:row.direct??row.gross}):({...row}));
      const d1Fit=todayIndex===0?window.ForecastMath.smallHourlyForecast({hours:(partial?.hours||[]).map(row=>({hour:row.hour,orders:row.gross})),references:refs.hourly.map((item,slot)=>({item:window.ForecastMath.launchHourlyItem(item),weight:slotWeight(slot,'hourly')})),startHour:window.ForecastMath.releaseHourForTarget(target,'launch',partial?.hours||[])}):null;
      const d1Unavailable=todayIndex===0&&(!partial?.hours?.length||!!d1Fit?.error);
      if(d1Unavailable)partial=null;
      const ownHourly=todayIndex>0?window.ForecastMath.intradayReference({buckets:actual?.hourly_days||[],days:resolvedFixed,today,launchDate:target.launchDate,dayType:date=>calendarType(date,0).type}):{curve:[],days:0},rollingHourlyCompletion=hour=>ownHourly.curve[hour]>0?Math.max(ownHourly.curve[hour],.005):hourlyCompletion(refs.hourly,hour);
      if(partial&&todayIndex>0&&!Number.isFinite(rollingHourlyCompletion(partial.last_hour)))partial=null;
      const sum=field=>resolvedFixed.reduce((total,row)=>total+Number(row[field]||0),0),actualGross=sum('gross'),actualSmall=resolvedFixed.every(row=>row.small_to_big!=null&&Number.isFinite(Number(row.small_to_big))&&Number(row.small_to_big)>=0)?sum('small_to_big'):NaN,actualDirect=resolvedFixed.every(row=>row.direct!=null&&Number.isFinite(Number(row.direct))&&Number(row.direct)>=0)?sum('direct'):NaN,completeLock=resolvedFixed.length===target.days&&resolvedFixed.every(row=>Number.isFinite(row.lock)),endedLockReference=stageInfo.key==='ended'&&!completeLock?historyList.find(item=>sameModel(item.generation||item.model,target.name)&&item.launch_date===target.launchDate&&Number(item.days)===target.days&&Math.abs(Number(item.gross)-actualGross)<.5&&Number.isFinite(item.lock)&&item.lock>=0&&Number(item.lock)<=actualGross):null,actualLock=endedLockReference?Number(endedLockReference.lock):stageInfo.key==='ended'&&!completeLock?NaN:sum('lock'),elapsed=calendarCompletedDays,partialFactor=partial?(todayIndex===0&&d1Fit?.total>0?d1Fit.observed/d1Fit.total:rollingHourlyCompletion(Math.max(Number(partial.last_hour||0),0))):1,dayIndex=partial?.index??elapsed;
      // Same-day snapshots are lower bounds for the same orders, not additive counts.
      const todayLockValues=stageInfo.key==='active'?[todayRow?.lock,latestHourly?.lock].map(observed).filter(Number.isFinite):[];
      const observedLockFloor=actualLock+(todayLockValues.length?Math.max(...todayLockValues):0);
      const hourlyFallbackUsed=todayIndex>0&&!partial&&window.ForecastMath.usableHourlySnapshot(latestHourly,'gross'),dailyFallbackUsed=!refs.daily.some(item=>adaptedDailyOrders(item,target.days).some(value=>Number(value)>0));
      const partialSmallRatio=dailyComponentShare(refs.small_progress,dayIndex,'daily_small',weighted(refs.small_progress,'d1_small_share',defaultSmallShare,'small_progress'),'small_progress'),partialDirectRatio=dailyComponentShare(refs.direct_progress,dayIndex,'daily_direct',weighted(refs.direct_progress,'d1_direct_share',baseShare,'direct_progress'),'direct_progress'),partialRatioTotal=partialSmallRatio+partialDirectRatio||1,partialEstimate=window.ForecastMath.intradayComponents(target.hasSmall===false&&partial?{...partial,small_to_big:0,direct:partial.gross}:partial,partialFactor,target.hasSmall===false?0:partialSmallRatio/partialRatioTotal,(stageInfo.key==='active'?[todayRow,latestHourly]:[]).map(row=>target.hasSmall===false&&row?{...row,small_to_big:0,direct:row.gross??row.direct}:row)),observedPartialSmall=partialEstimate.observedSmall,observedPartialDirect=partialEstimate.observedDirect,partialGross=partialEstimate.gross,partialSmall=partialEstimate.small,partialDirect=partialEstimate.direct,anchorSmall=actualSmall+partialSmall,anchorDirect=actualDirect+partialDirect,effectiveDays=Math.min(elapsed+(partial?1:0),target.days);
      const validQuantity=value=>value!==null&&value!==undefined&&value!==''&&typeof value!=='boolean'&&Number.isFinite(Number(value))&&Number(value)>=0;
      const componentIssues=['small_to_big','direct'].flatMap(field=>{
        const missing=resolvedFixed.filter(row=>!validQuantity(row[field])).map(row=>row.date);
        return missing.length?[`${field==='direct'?'直接大定':'小转大'}缺失或无效：${forecastDateRanges(missing)}（共${missing.length}天）`]:[];
      });
      const blockingErrors=window.ForecastMath.sourceBlockingIssues(actual?.validation_issues??target.validationIssues,actual?.hard_errors||target.hardErrors||[],target.windowChanged).map(issue=>issue.message||issue.code);
      if(target.windowInputErrors?.launch)blockingErrors.push(target.windowInputErrors.launch);
      if(extensionDateError)blockingErrors.push(extensionDateError);
      if(stageInfo.key==='unknown')blockingErrors.push((!target.launchDate?'首销开始日期未维护':stageInfo.label)+'，无法确定预测窗口');
      const rowIssues=window.ForecastMath.launchRowIssues(resolvedFixed,stageInfo.key==='ended'),missingGross=rowIssues.filter(issue=>issue.code==='GROSS_INVALID').map(issue=>issue.date),inconsistent=rowIssues.filter(issue=>issue.code==='COMPONENTS_INCONSISTENT').map(issue=>issue.date);
      if(inconsistent.length)blockingErrors.push(`小转大＋直接大定与大定不一致：${forecastDateRanges(inconsistent)}`);
      if(missingGross.length)blockingErrors.push(`大定缺失或无效：${forecastDateRanges(missingGross)}`);
      if(pastMissingIndexes.length){
        const missingDates=pastMissingIndexes.map(index=>isoDate(new Date(new Date(target.launchDate+'T00:00:00').getTime()+index*86400000))),latest=resolvedFixed.filter(row=>validQuantity(row.gross)).at(-1)?.date||'',
          unupdated=latest?missingDates.filter(day=>day>latest):[],gaps=missingDates.filter(day=>!unupdated.includes(day));
        if(gaps.length)blockingErrors.push(`已结束日大定缺失：${forecastDateRanges(gaps)}（共${gaps.length}天）`);
        if(unupdated.length)blockingErrors.push(`大定尚未更新：${forecastDateRanges(unupdated)}（最新完整真实日${latest}）；未更新日期不补0`);
      }
      const uniqueBlockingErrors=[...new Set(blockingErrors.filter(Boolean))],rawDataError=uniqueBlockingErrors.length>0,errorNode=root.querySelector('[data-forecast-data-error]');
      const hasSmall=target.hasSmall!==false,componentsReady=componentIssues.length===0;
      const d1Control=root.querySelector('[data-forecast-input="d1Gross"]'),d1Input=window.ForecastMath.launchD1Input(d1Control?.value);
      const usesManualD1=stageInfo.key==='before'||(stageInfo.key==='active'&&!hasSmall&&!resolvedFixed.some(row=>row.index===0)&&partial?.index!==0),d1InputError=usesManualD1?d1Input.error:'';
      if(d1Control){d1Control.setAttribute('aria-invalid',String(!!d1InputError));d1Control.setCustomValidity(d1InputError);}
      const d1Parts=(refs.daily||[]).map((item,slot)=>{const orders=adaptedDailyOrders(item,target.days),sum=orders.reduce((a,b)=>a+b,0);return {value:sum>0?orders[0]/sum:NaN,weight:slotWeight(slot,'daily')}}).filter(row=>Number.isFinite(row.value)&&row.weight>0),d1Weight=d1Parts.reduce((sum,row)=>sum+row.weight,0),d1Ratio=d1Weight?d1Parts.reduce((sum,row)=>sum+row.value*row.weight,0)/d1Weight:0;
      const directD1=resolvedFixed.find(row=>row.index===0)?.gross??(partial?.index===0?partialGross:null)??d1Input.value;
      const endedComplete=stageInfo.key==='ended'&&!rawDataError&&historyComplete;
      if(smallInput){const smallError=target.hasSmall!==false&&!endedComplete?smallCount.error:'';smallInput.setAttribute('aria-invalid',String(!!smallError));smallInput.setCustomValidity(smallError);}
      if(lockInput)lockInput.setAttribute('aria-invalid',String(!endedComplete&&!Number.isFinite(lockRate)));
      if(lockHint)lockHint.textContent=endedComplete?'首销已结束，展示真实锁单，不受预测参数影响':Number.isFinite(lockRate)?'用于两种方法的首销期锁单测算':'大定到锁单率需为0%～100%；锁单预测留空，大定预测保留';
      const parameterResult=window.ForecastMath.launchParameterTerminal({rawDataError,endedComplete,componentsReady,hasSmall,small,baseConversion,baseShare,directD1,d1Ratio,actualSmall,actualDirect,actualGross,anchorSmall,anchorDirect});
      const parameterAvailable=parameterResult.available,parameterRawSmall=parameterResult.rawSmall,parameterRawDirect=parameterResult.rawDirect,parameterSmall=parameterResult.small,parameterDirect=parameterResult.direct,parameterGross=parameterResult.gross,parameterAdjusted=parameterResult.adjusted;
      const referenceSmallEstimate=progressEstimate(stageInfo.key==='before'?[]:refs.small_progress,'small_progress',effectiveDays,target.days,'small_progress'),referenceDirectEstimate=progressEstimate(stageInfo.key==='before'?[]:refs.direct_progress,'direct_progress',effectiveDays,target.days,'direct_progress'),referenceSmallCompletion=referenceSmallEstimate.applied,referenceDirectCompletion=referenceDirectEstimate.applied,smallCompletionInput=root.querySelector('[data-forecast-input="progressSmallCompletion"]'),directCompletionInput=root.querySelector('[data-forecast-input="progressDirectCompletion"]');if(smallCompletionInput&&!progressOverride.small)smallCompletionInput.value=Number.isFinite(referenceSmallCompletion)?(referenceSmallCompletion*100).toFixed(1):'';if(directCompletionInput&&!progressOverride.direct)directCompletionInput.value=Number.isFinite(referenceDirectCompletion)?(referenceDirectCompletion*100).toFixed(1):'';const smallCompletion=endedComplete?1:window.ForecastMath.launchCompletion(referenceSmallCompletion,smallCompletionInput?.value,progressOverride.small),directCompletion=endedComplete?1:window.ForecastMath.launchCompletion(referenceDirectCompletion,directCompletionInput?.value,progressOverride.direct);
      const progressResult=window.ForecastMath.launchProgressTerminal({rawDataError,historyComplete,endedComplete,d1Unavailable,componentsReady,effectiveDays,hasSmall,smallCompletion,directCompletion,actualSmall,actualDirect,actualGross,anchorSmall:partial?anchorSmall:actualSmall,anchorDirect:partial?anchorDirect:actualDirect});
      const progressAvailable=progressResult.available,progressSmall=progressResult.small,progressDirect=progressResult.direct,progressGross=progressResult.gross;
      if(smallCompletionInput)smallCompletionInput.placeholder=Number.isFinite(referenceSmallCompletion)?`参考 ${(referenceSmallCompletion*100).toFixed(1)}%`:'等待参考';if(directCompletionInput)directCompletionInput.placeholder=Number.isFinite(referenceDirectCompletion)?`参考 ${(referenceDirectCompletion*100).toFixed(1)}%`:'等待参考';const actualSmallNode=root.querySelector('[data-forecast-progress-actual-small]'),actualDirectNode=root.querySelector('[data-forecast-progress-actual-direct]'),progressSource=root.querySelector('[data-forecast-progress-source]'),completionWarnings=[referenceSmallEstimate.clamped?`小转大原始${(referenceSmallEstimate.raw*100).toFixed(2)}% → 安全下限${(referenceSmallEstimate.applied*100).toFixed(1)}%`:'' ,referenceDirectEstimate.clamped?`直接大定原始${(referenceDirectEstimate.raw*100).toFixed(2)}% → 安全下限${(referenceDirectEstimate.applied*100).toFixed(1)}%`:'' ].filter(Boolean);if(actualSmallNode)actualSmallNode.textContent=!hasSmall?'不适用':resolvedFixed.length&&Number.isFinite(actualSmall)?`${fmt(actualSmall)}单`:'—';if(actualDirectNode)actualDirectNode.textContent=resolvedFixed.length&&Number.isFinite(actualDirect)?`${fmt(actualDirect)}单`:'—';const intradayNode=root.querySelector('[data-forecast-progress-intraday]');if(intradayNode){intradayNode.hidden=!partial;intradayNode.style.display=partial?'':'none';intradayNode.textContent=partial?`D${partial.index+1}全天估算：小转大${fmt(partialSmall)} / 直接大定${fmt(partialDirect)}；仅计入预测基准，不计入上述真实累计`:'';}if(progressSource){progressSource.classList.toggle('warning',completionWarnings.length>0);progressSource.innerHTML=`参考车型同期小转大完成率 <b>${Number.isFinite(smallCompletion)?(smallCompletion*100).toFixed(1)+'%':'—'}</b>${progressOverride.small?'（人工覆盖）':'（主辅加权）'}，同期直接大定完成率 <b>${Number.isFinite(directCompletion)?(directCompletion*100).toFixed(1)+'%':'—'}</b>${progressOverride.direct?'（人工覆盖）':'（主辅加权）'}。完成率已统一到当前车型${target.days}天首销周期：${esc(adaptationText(refs.small_progress,'small_progress',target.days))}；${esc(adaptationText(refs.direct_progress,'direct_progress',target.days))}。${completionWarnings.length?`<strong>低完成率保护已生效：${esc(completionWarnings.join('；'))}，请人工复核。</strong>`:'当前车型只提供真实累计量，不预先计算自身完成率。'}`;}
      const systemD1=Math.round(parameterGross*Math.min(Math.max(d1Ratio||.3,.08),.75)),manualD1=d1Input.supplied,plannedD1=manualD1?d1Input.value:systemD1;
      const buildRows=(scenario,availableScenario,method)=>{if(!availableScenario)return [];if(stageInfo.key==='before'&&d1InputError){scenario.available=false;scenario.bridgeError=d1InputError;scenario.bridgeWarnings=[];return [];}if(!endedComplete){scenario.small=Math.round(scenario.small);scenario.direct=Math.round(scenario.direct);scenario.gross=scenario.small+scenario.direct;scenario.lock=Math.max(Math.round(scenario.gross*lockRate),observedLockFloor);scenario.conversion=hasSmall&&small>0?scenario.small/small:NaN;scenario.share=scenario.gross?scenario.direct/scenario.gross:0;}const rows=resolvedFixed.map(row=>({...row,actual:true,day_type_label:'真实日',day_type_short:'真实'})),knownIndexes=new Set(rows.map(row=>row.index));let scenarioAnchorSmall=actualSmall,scenarioAnchorDirect=actualDirect;if(partial){rows.push({day:`D${partial.index+1}`,date:partial.date,gross:Math.round(partialGross),small_to_big:Math.round(partialSmall),direct:Math.round(partialDirect),actual:false,partial:true,index:partial.index,day_type_label:'分时滚动日',day_type_short:'分时'});knownIndexes.add(partial.index);scenarioAnchorSmall+=Math.round(partialSmall);scenarioAnchorDirect+=Math.round(partialDirect)}else if(stageInfo.key==='before'){const d1=Math.min(Math.max(plannedD1,0),Math.max(scenario.gross,0)),smallRatio=scenario.gross?scenario.small/scenario.gross:1-baseShare,d1Small=Math.round(d1*smallRatio),meta=calendarType(target.launchDate,0);rows.push({day:'D1',date:meta.date,gross:d1,small_to_big:d1Small,direct:Math.max(d1-d1Small,0),actual:false,d1_forecast:true,index:0,day_type_label:'D1专项预测',day_type_short:'D1'});knownIndexes.add(0);scenarioAnchorSmall=d1Small;scenarioAnchorDirect=Math.max(d1-d1Small,0)}
        if(partial&&knownIndexes.size===target.days){
          const last=rows.find(row=>row.partial);
          // No later days remain to absorb differences from the estimated terminal.
          scenario.small=actualSmall+last.small_to_big;scenario.direct=actualDirect+last.direct;
          scenario.gross=scenario.small+scenario.direct;scenario.lock=Math.max(Math.round(scenario.gross*lockRate),observedLockFloor);
          scenario.conversion=hasSmall&&small>0?scenario.small/small:NaN;scenario.share=scenario.gross?scenario.direct/scenario.gross:0;
          scenarioAnchorSmall=scenario.small;scenarioAnchorDirect=scenario.direct;
        }
        const factors=bridgeSettings(root,'launch',0).factors,pending=Array.from({length:target.days},(_,index)=>index).filter(index=>!knownIndexes.has(index)).map(index=>{const meta=calendarType(target.launchDate,index);return {index,...meta,past_missing:index<calendarCompletedDays,current_estimate:stageInfo.key==='active'&&index===todayIndex,shape:Math.max(dailyShape(refs.daily,index,target.days),.0001)}});
        const anchor=resolvedFixed.at(-1),allocationShape=index=>dailyShape(refs.daily,index,target.days);
        const allocate=(field,remaining)=>endedComplete||(!pending.length&&Math.round(remaining)<=0)?{values:[],warnings:[],error:''}:planBridge(root,calendarType,'launch',{remaining:Math.max(Math.round(remaining),0),anchor:anchor?Number(anchor[field]):null,anchorDate:anchor?.date||'',anchorShape:anchor?allocationShape(anchor.index):1,dates:pending.map(row=>row.date),shapes:pending.map(row=>allocationShape(row.index))});
        const smallPlan=allocate('small_to_big',scenario.small-scenarioAnchorSmall),directPlan=allocate('direct',scenario.direct-scenarioAnchorDirect);
        scenario.bridgeError=smallPlan.error||directPlan.error;scenario.bridgeWarnings=[...smallPlan.warnings,...directPlan.warnings];
        if(scenario.bridgeError){scenario.available=false;return [];}
        let futureSmall=smallPlan.values,futureDirect=directPlan.values;
        if(!partial&&pending[0]?.date===today){
          const observed=window.ForecastMath.intradayComponents(latestHourly||todayRow,1,scenario.gross?scenario.small/scenario.gross:.5,[todayRow,latestHourly].map(row=>hasSmall||!row?row:{...row,small_to_big:0,direct:row.gross??row.direct}));
          const smallFloor=window.ForecastMath.applyObservedFloor(futureSmall,observed.observedSmall),directFloor=window.ForecastMath.applyObservedFloor(futureDirect,observed.observedDirect);
          futureSmall=smallFloor.values;futureDirect=directFloor.values;
          if(smallFloor.raised||directFloor.raised){scenario.small+=smallFloor.raised;scenario.direct+=directFloor.raised;scenario.gross=scenario.small+scenario.direct;scenario.lock=Math.max(Math.round(scenario.gross*lockRate),observedLockFloor);scenario.conversion=hasSmall&&small>0?scenario.small/small:NaN;scenario.share=scenario.gross?scenario.direct/scenario.gross:0;scenario.bridgeWarnings.push('当天快照突破终局，按真实下限抬升；当日快照仅作下限');}
        }
        pending.forEach((row,index)=>rows.push({day:`D${row.index+1}`,date:row.date,gross:futureSmall[index]+futureDirect[index],small_to_big:futureSmall[index],direct:futureDirect[index],actual:false,index:row.index,past_missing:row.past_missing,current_estimate:row.current_estimate,day_type:row.type,day_type_label:row.past_missing?'历史缺失估算':row.current_estimate?'当日整日估算':row.label,day_type_short:row.past_missing?'补估':row.current_estimate?'今日':row.adjusted?'调':{workday:'工',weekend:'周',holiday:'假'}[row.type],adjusted:row.adjusted,official:row.official}));if(hasSmall&&!endedComplete)recomposeSources(rows,scenario,method,refs,target,anchor,pending);rows.sort((a,b)=>a.index-b.index);let cg=0,cs=0,cd=0,cc=0;return rows.map(row=>{cg+=Number(row.gross||0);cs+=Number(row.small_to_big||0);cd+=Number(row.direct||0);if(row.actual)cc=row.cancel!=null&&row.cancel!==''&&Number.isFinite(Number(row.cancel))?Number(row.cancel):NaN;if(row.actual&&!validQuantity(row.small_to_big))cs=NaN;if(row.actual&&!validQuantity(row.direct))cd=NaN;return {...row,daily_gross:Number(row.gross||0),cumulative_gross:cg,cumulative_small:Number.isFinite(cs)?cs:null,cumulative_direct:Number.isFinite(cd)?cd:null,small_completion:hasSmall&&scenario.small&&Number.isFinite(cs)?cs/scenario.small:null,direct_completion:scenario.direct&&Number.isFinite(cd)?cd/scenario.direct:null,small_conversion:hasSmall&&small>0&&Number.isFinite(cs)?cs/small:null,direct_share:cg&&Number.isFinite(cd)?cd/cg:null,cancel_rate:row.actual&&small&&Number.isFinite(cc)?cc/small:null,cut:row.index===Math.max(effectiveDays-1,0)}})};
      const scenarios={progress:{available:progressAvailable,small:progressSmall,direct:progressDirect,gross:progressGross,conversion:hasSmall&&small>0?progressSmall/small:NaN,share:progressGross?progressDirect/progressGross:0,lock:endedComplete?actualLock:progressGross*lockRate},parameter:{available:parameterAvailable,small:parameterSmall,direct:parameterDirect,gross:parameterGross,conversion:hasSmall&&small>0?parameterSmall/small:NaN,share:parameterGross?parameterDirect/parameterGross:0,lock:endedComplete?actualLock:parameterGross*lockRate,adjusted:parameterAdjusted,rawSmall:parameterRawSmall,rawDirect:parameterRawDirect,rawGross:parameterRawSmall+parameterRawDirect,requestedConversion:baseConversion,requestedShare:baseShare}};scenarios.progress.rows=buildRows(scenarios.progress,progressAvailable,'progress');scenarios.parameter.rows=buildRows(scenarios.parameter,parameterAvailable,'parameter');
      const extensionOptions={start:target.launchDate,originalEnd:stageInfo.end,end:extensionEnd,today,hasSmall,lockRate,observations:[...extensionSource.values()]};
      if(extended){
        for(const method of ['progress','parameter']){
          const base=scenarios[method];
          if(!base.available||base.bridgeError)continue;
          const extra=window.ForecastMath.launchExtensionRows({...extensionOptions,originalRows:base.rows,share:base.share});
          scenarios[method]=window.ForecastMath.extendLaunchScenario(base,extra,hasSmall?small:NaN);
        }
      }
      setScenarioValues('progress',scenarios.progress,lockRate,progressAvailable&&!scenarios.progress.bridgeError);setScenarioValues('parameter',scenarios.parameter,lockRate,parameterAvailable&&!scenarios.parameter.bridgeError);
      const completionInputErrors=endedComplete?[]:[hasSmall&&progressOverride.small&&smallCompletionInput?.value.trim()&&!Number.isFinite(smallCompletion)?'小转大人工完成率必须大于0%且不超过100%':'',progressOverride.direct&&directCompletionInput?.value.trim()&&!Number.isFinite(directCompletion)?'直接大定人工完成率必须大于0%且不超过100%':''].filter(Boolean);
      const progressReasons=[...uniqueBlockingErrors,...completionInputErrors],parameterReasons=[...uniqueBlockingErrors];
      if(progressResult.quantityError)progressReasons.push(progressResult.quantityError);
      if(parameterResult.quantityError)parameterReasons.push(parameterResult.quantityError);
      if(d1InputError)parameterReasons.push(d1InputError);
      if(!endedComplete){
        progressReasons.push(...componentIssues);parameterReasons.push(...componentIssues);
        if(d1Unavailable)progressReasons.push('D1分时缺失或参考分时曲线不足，无法估算D1全天');
        else if(effectiveDays<=0)progressReasons.push('尚无完整真实日或有效当日分时，方法一等待实际进度');
        else if(!completionInputErrors.length&&((hasSmall&&!Number.isFinite(smallCompletion))||!Number.isFinite(directCompletion)))progressReasons.push(`D${effectiveDays}参考累计完成率不足：${[hasSmall&&!Number.isFinite(smallCompletion)?'小转大':'',!Number.isFinite(directCompletion)?'直接大定':''].filter(Boolean).join('、')}`);
        else if(!(anchorSmall+anchorDirect>0))progressReasons.push('已发生数量为0，尚无有效实际进度用于推算终局');
        if(hasSmall){
          if(!(small>0))parameterReasons.push(smallOngoing?`有效小订预测总量尚未取得${smallResult?.error?'：'+smallResult.error:''}`:'最终总小订未取得，方法二缺少数量输入');
          if(smallCount.error)parameterReasons.push(smallCount.error);
          if(!(baseConversion>0&&baseConversion<=1))parameterReasons.push('小订转化率缺失或不在(0%,100%]内');
          if(!(baseShare>=0&&baseShare<1))parameterReasons.push('直接大定占比缺失或不在[0%,100%)内；不能用缺失比例当0计算');
        }else{
          if(!d1InputError&&!(directD1>0))parameterReasons.push('无小订车型需要有效D1大定量：优先真实／分时预测，首销前可人工填写D1预测');
          if(!(d1Ratio>0))parameterReasons.push('到天参考曲线缺少有效D1占比，不能推算直接大定终局');
        }
      }
      if(scenarios.progress.bridgeError)progressReasons.push(scenarios.progress.bridgeError);
      if(scenarios.parameter.bridgeError)parameterReasons.push(scenarios.parameter.bridgeError);
      const progressMissingReason=[...new Set(progressReasons)].join('；'),parameterMissingReason=[...new Set(parameterReasons)].join('；');
      const affected=[!scenarios.progress.available||scenarios.progress.bridgeError?'方法一':'',!scenarios.parameter.available||scenarios.parameter.bridgeError?'方法二':''].filter(Boolean);
      const noticeReasons=[...(!scenarios.progress.available||scenarios.progress.bridgeError?progressReasons.map(reason=>'方法一：'+reason):[]),...(!scenarios.parameter.available||scenarios.parameter.bridgeError?parameterReasons.map(reason=>'方法二：'+reason):[]),...(endedComplete?componentIssues:[])];
      showForecastCondition(errorNode,{stage:'首销预测',state:endedComplete&&!extended?'实际分项不完整':'条件不足',reasons:noticeReasons,impact:endedComplete&&!extended?'真实总大定正常展示；缺失分项及无法计算的比率留空，不再分配预测余量。':`${affected.join('、')}暂不输出预测；其他可用方法及已知实际数据保留。`});
      const bridgeErrors=[scenarios.progress.bridgeError,scenarios.parameter.bridgeError].filter(Boolean),bridgeNotice=root.querySelector('[data-bridge-stage="launch"] [data-bridge-notice]');
      if(bridgeNotice&&!bridgeErrors.length)bridgeNotice.textContent=[...new Set([...scenarios.progress.bridgeWarnings||[],...scenarios.parameter.bridgeWarnings||[]])].join('；')||'两种方法分别保持自身剩余量；以前一完整真实日衔接，再按逐日权重渐进分配。';
      const parameterMethodStatus=root.querySelector('[data-forecast-method-status="parameter"]');if(parameterMethodStatus&&(!parameterAvailable||scenarios.parameter.bridgeError))parameterMethodStatus.textContent=parameterMissingReason;
      const progressMethodStatus=root.querySelector('[data-forecast-method-status="progress"]');if(progressMethodStatus)progressMethodStatus.textContent=progressAvailable?(hasSmall?`完成率 ${(smallCompletion*100).toFixed(1)}% / ${(directCompletion*100).toFixed(1)}%`:`直接大定完成率 ${(directCompletion*100).toFixed(1)}%`):progressMissingReason;
      for(const task of ['small_progress','conversion','direct_share'])root.querySelectorAll(`[data-forecast-task="${task}"]`).forEach(card=>card.hidden=!hasSmall);
      for(const field of ['small','conversion','direct','progressSmallCompletion']){const input=root.querySelector(`[data-forecast-input="${field}"]`);if(input?.closest('label'))input.closest('label').hidden=!hasSmall;}
      if(!hasSmall)for(const method of ['progress','parameter']){
        for(const field of ['small','conversion']){const node=root.querySelector(`[data-forecast-value="${method}-${field}"]`);if(node)node.textContent='不适用';}
        const note=root.querySelector(`[data-forecast-kpi-note="${method}-gross"]`);if(note)note.textContent=method==='progress'?'直接大定真实进度 ÷ 参考同期完成率':'有效D1大定量 ÷ 到天参考D1占比';
      }
      const d1Row=resolvedFixed.find(row=>row.index===0),d1Completed=!!d1Row,d1Wrap=root.querySelector('[data-forecast-d1-input-wrap]'),d1Title=root.querySelector('[data-forecast-d1-title]'),d1Stage=root.querySelector('[data-forecast-d1-stage]'),d1Value=root.querySelector('[data-forecast-d1-value]'),d1Note=root.querySelector('[data-forecast-d1-note]'),stageNeedsActual=stageInfo.key==='active'||stageInfo.key==='ended',d1FieldSource=field=>target.fieldSources?.[`首销日·${field}`]||'数据缺失',d1SourceText=`大定：${d1FieldSource('gross')}；小转大：${d1FieldSource('small_to_big')}；直接大定：${d1FieldSource('direct')}`;if(d1Wrap)d1Wrap.hidden=target.hasSmall===false?!(!d1Completed&&!partial):d1Completed||!!partial||stageNeedsActual;if(d1Completed){d1Title.textContent='D1实际大定';d1Stage.textContent='已结束 · 真实值冻结';d1Value.textContent=fmt(d1Row.gross);d1Note.textContent=`${d1SourceText}。预测值不再填写和使用`}else if(partial&&partial.index===0){d1Title.textContent='D1预计全天大定';d1Stage.textContent=`进行中 · 截至${partial.last_hour}时`;d1Value.textContent=fmt(partialGross);d1Note.textContent=`当前累计${fmt(partial.gross)}单 ÷ 同期分时完成率${(partialFactor*100).toFixed(1)}%；${hourlyFallbackUsed?'无可用历史分时曲线，当前使用通用线性回退（低置信度）':'来自当前主辅分时参考'}`}else if(stageNeedsActual){d1Title.textContent='D1真实大定';d1Stage.textContent=d1Unavailable?'无D1分时数据':'数据缺失';d1Value.textContent='—';d1Note.textContent=d1Unavailable?'无D1分时数据或参考不足，无法估算D1全天；首销方法二可独立使用有效小订输入。':`按绝对日期已${stageInfo.key==='ended'?'结束':'开始'}，D1大定按阶段顺序逐字段回退后仍缺失`}else{d1Title.textContent='D1预测大定';d1Stage.textContent='首销前 · 可人工调整';d1Value.textContent=d1InputError?'—':fmt(scenarios.parameter.rows.find(row=>row.index===0)?.gross??plannedD1);d1Note.textContent=d1InputError|| (manualD1?'采用人工输入值':`系统按D1参考传播名相对量级建议${fmt(systemD1)}单`);};root.querySelector('[data-forecast-d1-small]').textContent=d1InputError||(stageNeedsActual&&!d1Completed&&partial?.index!==0)?'—':fmt(d1Completed?d1Row.small_to_big:partial?.index===0?partialSmall:(scenarios.parameter.rows.find(row=>row.index===0)?.small_to_big??plannedD1*(1-baseShare)));root.querySelector('[data-forecast-d1-direct]').textContent=d1InputError||(stageNeedsActual&&!d1Completed&&partial?.index!==0)?'—':fmt(d1Completed?d1Row.direct:partial?.index===0?partialDirect:(scenarios.parameter.rows.find(row=>row.index===0)?.direct??plannedD1*baseShare));
      const d1Details=d1Note.closest('details');
      if(d1Details.dataset.completed!==String(d1Completed)){
        d1Details.open=!d1Completed;d1Details.dataset.completed=String(d1Completed);
      }
      const suggest=suggestions(),gapWarning=pastMissingIndexes.length?`；D${pastMissingIndexes.map(index=>index+1).join('、D')}已过期但数据缺失`:'' ,status=effectiveDays?`绝对日期判定为${stageInfo.label}${stageInfo.key==='active'?`D${stageInfo.day}`:''}；已取得${resolvedFixed.length}/${calendarCompletedDays}个完整真实日，真实大定 <b>${fmt(actualGross)}</b> 单${partial?`；当前日按${partial.last_hour}时进度反推全天`:''}${gapWarning}`:stageInfo.key==='before'?'首销期尚未开始，方法一等待真实进度':`绝对日期判定为${stageInfo.label}，但当前优先数据源没有可用真实进度`,parameterWarning=parameterAdjusted?`<strong>方法二原参数终值${fmt(parameterRawSmall+parameterRawDirect)}单已低于真实累计分量，现按真实下限抬升至${fmt(parameterGross)}单；KPI和未来剩余量已同步。</strong>`:'',implicitConversionWarning=progressAvailable&&scenarios.progress.conversion>1?`<strong>方法一隐含小订转化率${(scenarios.progress.conversion*100).toFixed(1)}%超过100%，请复核总小订、真实累计量及参考完成率。</strong>`:'';root.querySelector('[data-forecast-suggestion]').innerHTML=rawDataError?'首销预测条件不足，具体原因和影响范围见上方提示；已知实际数据保留。':`${status}。${parameterAvailable?`方法二系统建议：转化率<b>${formatParameterRate(suggest.conversion)}</b> · 直接大定占比<b>${formatParameterRate(suggest.direct)}</b>；公共参数建议：大定到锁单率<b>${formatParameterRate(suggest.lock)}</b>（首销期锁单÷总大定）。当前${manualOverride?'含人工调整':'与参考均值同步'}。${parameterWarning}${implicitConversionWarning}`:`方法二不可用：${parameterMissingReason}，当前不输出结果。${implicitConversionWarning}`}`;
      if(!hasSmall&&!endedComplete){
        if(progressSource)progressSource.textContent=`无小订阶段，仅使用直接大定真实累计量和参考同期完成率（${Number.isFinite(directCompletion)?(directCompletion*100).toFixed(1)+'%':'未取得'}）；不计算小转大和小订转化率。`;
        root.querySelector('[data-forecast-suggestion]').textContent=`无小订阶段：方法一按直接大定实际进度推算；方法二按有效D1大定量÷到天参考D1占比推算。两种方法共用到天基础曲线分配剩余量。大定到锁单率${formatParameterRate(lockRate)}。`;
        if(parameterAvailable&&parameterMethodStatus)parameterMethodStatus.textContent=`直接大定参数法 · D1量${fmt(directD1)} ÷ D1占比${(d1Ratio*100).toFixed(1)}%`;
      }
      const pendingRows=scenarios.parameter.rows.filter(row=>!row.actual&&!row.partial&&!row.extension),backfillRows=pendingRows.filter(row=>row.past_missing),todayEstimateRows=pendingRows.filter(row=>row.current_estimate),futureRows=pendingRows.filter(row=>!row.past_missing&&!row.current_estimate),counts={workday:futureRows.filter(row=>row.day_type==='workday').length,weekend:futureRows.filter(row=>row.day_type==='weekend').length,holiday:futureRows.filter(row=>row.day_type==='holiday').length,adjusted:futureRows.filter(row=>row.adjusted).length,uncovered:futureRows.filter(row=>row.date&&!row.official).length},allocation=root.querySelector('[data-forecast-allocation-note]');if(allocation){allocation.classList.toggle('warning',dailyFallbackUsed);allocation.textContent=`到天基础曲线：${dailyFallbackUsed?'无可用历史参考，使用通用幂衰减回退（低置信度）':'当前主辅历史参考'}。过期缺失补估${backfillRows.length}天，当日整日估算${todayEstimateRows.length}天，真正未来日期${futureRows.length}天：工作日${counts.workday}天（含调休上班${counts.adjusted}天）、普通周末${counts.weekend}天、法定放假${counts.holiday}天；周末调休按工作日处理。三类日期不会混标；两种方法共用首销日历系数，分别以前一完整真实日衔接，再将差额渐进分配，保持各自剩余量不变。${counts.uncovered?`其中${counts.uncovered}天超出已公布年度，仅按自然周判断。`:''}`;}
      if(endedComplete&&!extended){
        const closedText='首销期已结束 · 按真实结果收口，不再分配预测余量';
        for(const key of ['progress','parameter']){
          const methodStatus=root.querySelector(`[data-forecast-method-status="${key}"]`);
          if(methodStatus)methodStatus.textContent=closedText;
          root.querySelectorAll(`[data-forecast-kpi-note^="${key}-"]`).forEach(node=>node.textContent='首销期完整真实累计');
        }
        if(bridgeNotice)bridgeNotice.textContent=closedText;
        if(progressSource){progressSource.classList.remove('warning');progressSource.textContent=closedText;}
        if(allocation){allocation.classList.remove('warning');allocation.textContent=closedText;}
        root.querySelector('[data-forecast-suggestion]').textContent=closedText+(componentIssues.length?'；'+componentIssues.join('；'):'');root.querySelectorAll('.forecast-scenario-lock>span').forEach(node=>node.textContent='首销期实际锁单');root.querySelectorAll('.forecast-scenario-lock>small').forEach(node=>node.textContent=endedLockReference?'逐日锁单未完整，采用汇总表已确认终值':'完整真实日锁单合计');
      }
      if(extended){
        if(endedComplete){
          const note=root.querySelector('[data-forecast-suggestion]');
          note.textContent=today>extensionEnd?`首销延期至 ${extensionEnd}，原窗口和延期均按已结束日实绩汇总。`:
            `原首销窗口已收口；延期至 ${extensionEnd}，已结束延期日取实绩，其余延期日按原窗口最低日量估算。`;
        }
        for(const [method,scenario] of Object.entries(scenarios)){
          const node=root.querySelector(`[data-forecast-method-status="${method}"]`);
          if(node&&scenario.available)node.textContent=`延期至 ${extensionEnd} · ${extensionDays}天`+
            (today<=extensionEnd&&scenario.extensionMinimum!==null?` · 延期日基准 ${fmt(scenario.extensionMinimum)}单`:'');
          else if(node&&scenario.bridgeError)node.textContent=scenario.bridgeError;
          if(scenario.available){
            const note=root.querySelector(`[data-forecast-kpi-note="${method}-gross"]`);
            if(note)note.textContent=today>extensionEnd?'含延期实绩':'原窗口大定＋延期大定';
            const lockCard=root.querySelector(`[data-forecast-value="${method}-lock"]`)?.closest('.forecast-scenario-lock');
            if(lockCard&&today>extensionEnd){lockCard.querySelector('span').textContent='首销期实际锁单';lockCard.querySelector('small').textContent='含延期实绩';}
          }
        }
        if(endedComplete&&lockHint)lockHint.textContent=today<=extensionEnd?'原窗口已收口，锁单率用于延期预测':'首销及延期均已结束';
      }
      // The shared suggestion retains the closed-period reason once.
      const partialComponentNote=partial&&partialEstimate.estimated?`当日分项：${partial.component_status||'分项缺失或未核对'}；未核对分项不作为真实输入，按历史参考占比估算，已知真实数量保留。`:'';
      if(partialComponentNote)root.querySelector('[data-forecast-suggestion]').append(document.createTextNode(' '+partialComponentNote));
      for(const node of [bridgeNotice, progressSource, allocation])if(node)node.hidden=endedComplete;
      const evidencePane=root.querySelector('#forecast-pane-evidence');
      if(evidencePane)evidencePane.dataset.stageEnded=String(endedComplete&&!extended);
      setEstimate('day_component_split',resolvedFixed.some(row=>row.component_derived)?`${target.name} | 已结束日小转大/直接大定缺失，按参考占比拆分真实大定：${resolvedFixed.filter(row=>row.component_derived).map(row=>row.day).join('、')}`:'');
      setEstimate('hourly_fallback',todayIndex!==0&&!endedComplete&&hourlyFallbackUsed?`${target.name} | 当前采集小时缺少可用的同期完成率；当日采用正常逐日分配，并保留实绩下限`:'');
      setEstimate('daily_fallback',!endedComplete&&dailyFallbackUsed?`${target.name} | 到天基础曲线无可用历史参考，按通用幂衰减回退（低置信度）`:'');
      setEstimate('partial_day',partial?`${target.name} | D${partial.index+1}全天量按分时进度反推：真实累计${fmt(partial.gross)}÷同期完成率${(partialFactor*100).toFixed(1)}%${ownHourly.curve[partial.last_hour]>0?`（本车型${ownHourly.days}个完整非D1日分时基准）`:partial.index>0?'（借用历史D1分时曲线，低置信度）':''}`:'');
      setEstimate('partial_components',partialComponentNote?`${target.name} | ${partialComponentNote}`:'');
      setEstimate('method1_completion',!endedComplete&&progressAvailable?`${target.name} | 方法一同期完成率取自主辅历史参考并重定基：${adaptationText(refs.small_progress,'small_progress',target.days)}；${adaptationText(refs.direct_progress,'direct_progress',target.days)}`:'');
      setEstimate('method1_floor',completionWarnings.length?`${target.name} | 方法一低完成率保护已生效：${completionWarnings.join('；')}`:'');
      setEstimate('method2_params',parameterAvailable&&!manualOverride?`${target.name} | 方法二参数采用参考加权均值（估算）：转化率${formatParameterRate(suggest.conversion)} / 直接大定占比${formatParameterRate(suggest.direct)} / 大定到锁单率${formatParameterRate(suggest.lock)}`:'');
      setEstimate('method2_floor',parameterAdjusted?`${target.name} | 方法二原参数终局${fmt(parameterRawSmall+parameterRawDirect)}单低于真实累计，已按真实下限抬升至${fmt(parameterGross)}单`:'');
      setEstimate('d1_forecast',stageInfo.key==='before'&&!manualD1&&parameterAvailable?`${target.name} | D1为预测值：方法二终局${fmt(parameterGross)}×历史D1占比${(Math.min(Math.max(d1Ratio||.3,.08),.75)*100).toFixed(1)}%（钳制8%~75%）`:'');
      setEstimate('calendar_uncovered',counts.uncovered?`${target.name} | ${counts.uncovered}个未来日期超出已公布年度放假安排，日历类型按自然周估算`:'');
      const stageBadge=extended&&today>stageInfo.end?(displayStage.key==='active'?`首销延期进行中 · D${displayStage.day}`:'首销延期已结束'):stageInfo.key==='active'?`${stageInfo.label} · D${stageInfo.day}${partial?'（分时）':''}`:stageInfo.label,latest=target.sourceLatestDate?`，数据更新至${target.sourceLatestDate}`:'',sheet=actual?.day_source?.sheet?`（${actual.day_source.sheet}）`:'',fieldText=Object.entries(target.fieldSources||{}).filter(([field])=>['总小订','首销日明细','分时进度'].includes(field)).map(([field,value])=>`${field}：${value}`).join('；'),missing=target.missingFields?.length?`；缺失字段：${target.missingFields.join('、')}`:'',gaps=pastMissingIndexes.length?`；过期缺失日期：${pastMissingIndexes.map(index=>`D${index+1}`).join('、')}`:'',stageSource=target.dataMissing?`${stageInfo.label}；时间窗口取自${target.dateSourceLabel}；按规则应读取的数据源均无可用数据，当前标记为数据缺失`:`${stageInfo.label}；时间窗口取自${target.dateSourceLabel}；主来源${target.selectedSourceLabel}${sheet}${latest}${fieldText?`；字段来源：${fieldText}`:''}${missing}${gaps}`;setForecastStageSummary(root,'launch',stageBadge,stageSource+(extended?`；首销延期至${extensionEnd}`:''));
      const hourlyBucket=todayIndex===0?latestHourly:(actual?.hourly_days||[]).find(row=>row.date===target.launchDate&&row.date<=today),hourlyDay=indexedDays.find(row=>row.date===hourlyBucket?.date),hourly=window.ForecastMath.hourlyComparison(hourlyBucket,{today,dailyTotal:hourlyDay?.gross,forecastTotal:partialGross,completion:todayIndex===0&&!d1Unavailable?hour=>d1Fit.curve[hour]:undefined}),hourlyActual=hourly.actual,hourlyForecast=hourly.forecast;if(todayIndex===0&&!d1Unavailable){hourlyActual.splice(0,24,...d1Fit.actual);hourlyForecast.splice(0,24,...d1Fit.forecast);}const startHour=hourlyBucket?.hours?.find(row=>row.gross>0)?.hour??-1;if(startHour>=0)for(let hour=0;hour<startHour;hour++){hourlyActual[hour]=null;hourlyForecast[hour]=null;}hourly.day=hourly.date?dayIndexForDate(target.launchDate,hourly.date)+1:null;hourly.referenceCurve=[];hourly.referenceLabel='D1真实小时新增与累计占比拟合；不参考历史D1绝对量';hourly.missing=!hourlyBucket?.hours?.length;
      let knownGross=0,knownSmall=0,knownDirect=0;
      const knownByIndex=new Map(resolvedFixed.map(row=>[row.index,row]));
      // Keep calendar positions and independently known daily components when
      // prediction is unavailable. An unknown prefix is not a cumulative total.
      const knownDays=Math.max(calendarCompletedDays,...resolvedFixed.map(row=>row.index+1),0);
      const knownActualRows=Array.from({length:knownDays},(_,index)=>{
        const row=knownByIndex.get(index)||{index,date:calendarType(target.launchDate,index).date,gross:null,small_to_big:null,direct:null};
        knownGross=validQuantity(row.gross)&&Number.isFinite(knownGross)?knownGross+Number(row.gross):NaN;
        knownSmall=validQuantity(row.small_to_big)&&Number.isFinite(knownSmall)?knownSmall+Number(row.small_to_big):NaN;
        knownDirect=validQuantity(row.direct)&&Number.isFinite(knownDirect)?knownDirect+Number(row.direct):NaN;
        return {...row,day:`D${index+1}`,actual:true,missing:!validQuantity(row.gross),daily_gross:validQuantity(row.gross)?Number(row.gross):null,cumulative_gross:Number.isFinite(knownGross)?knownGross:null,cumulative_small:Number.isFinite(knownSmall)?knownSmall:null,cumulative_direct:Number.isFinite(knownDirect)?knownDirect:null,small_conversion:hasSmall&&small>0&&Number.isFinite(knownSmall)?knownSmall/small:null,direct_share:knownGross>0&&Number.isFinite(knownGross)&&Number.isFinite(knownDirect)?knownDirect/knownGross:null};
      });
      let actualLockRate=knownActualRows.length>0&&knownActualRows.every(row=>validQuantity(row.gross))&&(endedLockReference||knownActualRows.every(row=>validQuantity(row.lock)))&&actualGross>0?actualLock/actualGross:NaN;
      if(extended&&today>stageInfo.end){
        const closedExtensionDays=Math.min(extensionDays,dayIndexForDate(stageInfo.end,today)-1);
        const finished=[...extensionSource.values()].filter(row=>row.date<today);
        actualLockRate=completeLock||endedLockReference
          ? finished.length===closedExtensionDays?ratio(actualLock+finished.reduce((sum,row)=>sum+observed(row.lock),0),
              actualGross+finished.reduce((sum,row)=>sum+observed(row.gross),0)):NaN
          : NaN;
      }
      if(extended&&(!scenarios.progress.rows.length||!scenarios.parameter.rows.length)){
        const extra=window.ForecastMath.launchExtensionRows({...extensionOptions,originalRows:knownActualRows,share:NaN});
        for(const row of extra.rows.filter(row=>row.actual)){
          knownGross+=observed(row.gross);knownSmall+=observed(row.small_to_big);knownDirect+=observed(row.direct);
          knownActualRows.push({...row,daily_gross:row.gross,missing:!validQuantity(row.gross),cumulative_gross:knownGross,
            cumulative_small:knownSmall,cumulative_direct:knownDirect,small_conversion:ratio(knownSmall,small),direct_share:ratio(knownDirect,knownGross)});
        }
      }
      root._forecastComparison={name:target.name,extensionEnd:extended?extensionEnd:'',rows:scenarios.progress.rows.length?scenarios.progress.rows:scenarios.parameter.rows.length?scenarios.parameter.rows:knownActualRows,progressRows:scenarios.progress.rows,parameterRows:scenarios.parameter.rows,scenarios,hourlyActual,hourlyForecast,hourly,actualRates:{net_rate:NaN,lock_rate:actualLockRate},forecastRates:endedComplete&&(!extended||today>extensionEnd)?{net_rate:NaN,lock_rate:actualLockRate}:{net_rate:parameterReference(refs.lock,'net_rate','lock').value,lock_rate:lockRate}};
      // Capture unrounded inputs alongside the default forecast for later replay.
      root._forecastComparison.replayFactors={
        smallTotal:hasSmall?small:null,smallEstimated:!!linkSmall,intradayEstimate:!!partial,
        anchorParts:{small_to_big:hasSmall?anchorSmall:null,direct:anchorDirect},
        observedParts:{small_to_big:hasSmall?actualSmall:null,direct:actualDirect,gross:actualGross},
        progress:{small_to_big:hasSmall?smallCompletion:null,direct:directCompletion}
      };
      if(linkSmall){const node=root.querySelector('[data-forecast-suggestion]');node.textContent=(smallResult.error?`小订预测不可用：${smallResult.error}`:`首销方法二的总小订采用当前小订预测 ${fmt(small)} 单；该值为预测，随小订参数更新。`)+(node.textContent?' '+node.textContent:'');}
      root._syncParameterResets?.();root._steadyForecastUpdate?.();root._renderImportedForecast?.();renderScaleCheck({...target,small},scenarios);renderForecastDecisionChartV2(root,scenarios.progress.rows.length?scenarios.progress.rows:knownActualRows,'progress');renderForecastDecisionChartV2(root,scenarios.parameter.rows.length?scenarios.parameter.rows:knownActualRows,'parameter');renderForecastWeeklyV2(root,scenarios.progress.rows.length?scenarios.progress.rows:knownActualRows,'progress');renderForecastWeeklyV2(root,scenarios.parameter.rows.length?scenarios.parameter.rows:knownActualRows,'parameter');renderForecastReferenceChartV2(root,data,history);root._syncChartScrollHints?.();if(root.querySelector('[data-forecast-pane="score"].active'))renderScoreDashboard(target);
    };
    const syncChartScrollHints=(scope=root)=>{
      scope.querySelectorAll('.forecast-result-chart-scroll, .forecast-compact-line-scroll').forEach(box=>{
        if(!box.dataset.scrollHintBound){
          box.dataset.scrollHintBound='true';
          box.addEventListener('scroll',()=>{
            const maxLeft=Math.max(0,box.scrollWidth-box.clientWidth);
            box.dataset.scrollLeft=String(maxLeft>2&&box.scrollLeft>2);
            box.dataset.scrollRight=String(maxLeft>2&&box.scrollLeft<maxLeft-2);
          },{passive:true});
        }
        const maxLeft=Math.max(0,box.scrollWidth-box.clientWidth);
        box.dataset.scrollLeft=String(maxLeft>2&&box.scrollLeft>2);
        box.dataset.scrollRight=String(maxLeft>2&&box.scrollLeft<maxLeft-2);
      });
    };
    root._syncChartScrollHints=()=>syncChartScrollHints(root);
    const decisionGrid=root.querySelector('.forecast-decision-grid');
    const layoutToggle=root.querySelector('[data-decision-layout-toggle]');
    if(decisionGrid&&layoutToggle){
      layoutToggle.onclick=()=>{
        const stacked=decisionGrid.dataset.layout==='stacked';
        if(stacked)delete decisionGrid.dataset.layout;
        else decisionGrid.dataset.layout='stacked';
        layoutToggle.setAttribute('aria-pressed',String(!stacked));
        layoutToggle.textContent=!stacked?'双列对比':'单列全宽';
        requestAnimationFrame(()=>syncChartScrollHints(decisionGrid));
      };
    }
    onResizeScrollHints=()=>syncChartScrollHints(root);
    window.addEventListener('resize',onResizeScrollHints,{passive:true});
    const activateForecastTab=(id,writeHistory=true)=>{if(!forecastViews.includes(id))return;applyForecastView(root,id);if(state.forecastStage==='launch'&&id==='evidence'){const target=targetState();root.querySelectorAll('[data-forecast-task]').forEach(card=>refreshCardExplanation(card,target));renderForecastReferenceChartV2(root,data,history)}requestAnimationFrame(()=>syncChartScrollHints(root));if(writeHistory)syncUrl('push')};
    root.querySelectorAll('[data-forecast-stage-switch]').forEach(button=>button.onclick=()=>activateForecastStage(button.dataset.forecastStageSwitch));
    const forecastTabButtons=[...(root._forecastToolbar || root).querySelectorAll('[data-forecast-tab]')];
    forecastTabButtons.forEach(button=>{button.onclick=()=>activateForecastTab(button.dataset.forecastTab);button.onkeydown=event=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const visible=forecastTabButtons.filter(tab=>!tab.hidden&&!tab.disabled),index=visible.indexOf(button),next=event.key==='Home'?0:event.key==='End'?visible.length-1:(index+(event.key==='ArrowRight'?1:-1)+visible.length)%visible.length;visible[next]?.focus();if(visible[next])activateForecastTab(visible[next].dataset.forecastTab)}});
    root.querySelectorAll('[data-forecast-score-jump]').forEach(button=>button.onclick=()=>{activateForecastTab('score');requestAnimationFrame(()=>{const detail=root.querySelector(`[data-launch-score-task="${CSS.escape(button.dataset.forecastScoreJump)}"]`);if(detail){detail.focus({preventScroll:true});detail.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'})}})});
    let forecastUpdateTimer=null;const scheduleForecastUpdate=()=>{clearTimeout(forecastUpdateTimer);forecastUpdateTimer=setTimeout(()=>{if(root.isConnected)update()},120)};
    root.querySelectorAll('[data-forecast-input],[data-forecast-allocation]').forEach(input=>input.oninput=()=>{if(['conversion','direct','lock'].includes(input.dataset.forecastInput))setOverride(input.dataset.forecastInput);if(input.dataset.forecastInput==='progressSmallCompletion')progressOverride.small=true;if(input.dataset.forecastInput==='progressDirectCompletion')progressOverride.direct=true;scheduleForecastUpdate()});
    root.querySelectorAll('[data-forecast-ref]').forEach(select=>select.onchange=()=>{const card=select.closest('[data-forecast-task]');if(card.dataset.forecastTask==='daily_slope'){const others=[...card.querySelectorAll('[data-forecast-ref]')];for(const other of others)if(other!==select&&select.value&&other.value===select.value)other.value='';}const matching=[...card.querySelectorAll('[data-forecast-chart-ref]')].find(input=>input.value===select.value);if(matching)matching.checked=true;updatePickerCount(card);refreshCardExplanation(card,targetState());renderForecastReferenceChartV2(root,data,history,card);renderScoreDashboard(targetState());if(card.dataset.forecastTask==='daily_slope')return;applySystemSuggestion();update()});
    root.querySelectorAll('[data-forecast-ref-weight]').forEach(input=>input.oninput=()=>{const card=input.closest('[data-forecast-task]');updateWeightSummary(card);applySystemSuggestion();scheduleForecastUpdate()});
    root.querySelectorAll('[data-forecast-chart-ref]').forEach(input=>input.onchange=()=>{const card=input.closest('[data-forecast-task]');updatePickerCount(card);renderForecastReferenceChartV2(root,data,history,card)});
    root.querySelectorAll('[data-forecast-ref-quick]').forEach(button=>button.onclick=()=>{root.dataset.forecastDirty='true';const card=button.closest('[data-forecast-task]');setChartSelection(card,button.dataset.forecastRefQuick,button.dataset.brand||'');renderForecastReferenceChartV2(root,data,history,card)});
    root._refreshVehiclePrices=()=>{
      root._smallForecastRefreshReferences?.();
      root._smallForecastUpdate?.();
      refreshReferences();
      applySystemSuggestion();
      update();
      root._steadyForecastRefreshReferences?.();
      root._steadyForecastUpdate?.();
      root._renderImportedForecast?.();
    };
    targetSettings.querySelectorAll('[data-forecast-target]').forEach(control=>{
      let timer;
      const apply=()=>{refreshReferences();root._smallForecastRefreshReferences?.();root._steadyForecastRefreshReferences?.();applySystemSuggestion();root._smallForecastUpdate?.();update();root._steadyForecastUpdate?.();root._renderImportedForecast?.();};
      control.onchange=()=>{clearTimeout(timer);apply();};
      control.oninput=()=>{clearTimeout(timer);timer=setTimeout(()=>{if(root.isConnected)apply();},120);};
    });
    const extendedTargetState=()=>{
      const target=targetState(),forecast=root._forecastComparison;
      let end=forecast?.name===target.name?forecast.extensionEnd:'';
      if(state.forecastStage==='steady'&&data.steady_targets?.some(row=>row.aggregate&&row.name===target.name)){
        for(const campaign of data.targets||[]){
          if(!campaign.secondary_generation||campaign.primary_generation!==target.name)continue;
          const window=savedLaunchExtension(campaign);
          if(window&&window.end>(end||target.endDate))end=window.end;
        }
      }
      return withLaunchExtension(target,end);
    };
    bindForecastImport(root,{sameModel,targetState:extendedTargetState,todayIso,stageInfo:absoluteStage,actualForTarget,actualRows:(stage,target,actual)=>{
      if(stage==='launch'){
        const extension=target.originalLaunchEnd?(actual?.launch_extension_days||[]).filter(row=>row.date>target.originalLaunchEnd&&row.date<=target.endDate):[];
        return [...actual?.days||[],...extension].map(row=>({date:row.date,value:row.gross}));
      }
      if(stage==='steady')return (data.steady_history||[]).find(item=>sameModel(item.generation||item.model,target.name))?.daily?.map(row=>({date:row.date,value:row.lock}))||[];
      const rows=(actual?.small_daily_days||[]).map(row=>({date:row.date,value:row.orders}));
      const history=(data.small_order_history||[]).find(item=>sameModel(item.generation||item.model,target.name)&&item.small_start_date===target.smallStartDate);
      if(history?.daily_actual!==false)(history?.dates||[]).forEach((date,i)=>{if(!rows.some(row=>row.date===date))rows.push({date,value:history.daily_orders?.[i]});});
      return rows;
    }});
    const lifecycleContext={generatedAt:DATA.meta?.generated_at,sameModel,findTarget,findActual,findStageActual,targetState,todayIso,calendarType,calendarProfile,calendarSimilarity,planBridge:(stage,args)=>planBridge(root,calendarType,stage,args),factors:stage=>bridgeSettings(root,stage,0).factors,onForecast:()=>scheduleForecastUpdate()};bindSmallOrderForecast(root,data,lifecycleContext);bindSteadyForecast(root,data,{...lifecycleContext,targetState:extendedTargetState});
    root.querySelectorAll('[data-bridge-control]').forEach(input=>{let timer;const apply=()=>{
      root.dataset.forecastDirty='true';
      if(['workday','weekend','holiday'].includes(input.dataset.bridgeControl)){
        if(input.closest('[data-bridge-stage]')?.dataset.bridgeStage==='small')root._smallForecastRefreshReferences?.();
        else{refreshReferences();applySystemSuggestion();}
      }
      root._smallForecastUpdate?.();update();
    };input.onchange=()=>{clearTimeout(timer);apply()};input.oninput=()=>{clearTimeout(timer);timer=setTimeout(()=>{if(root.isConnected)apply()},120)}});
    refreshReferences();applySystemSuggestion();update();activateForecastTab(state.forecastView||'result',false);bindForecastLifecycleNavigation(root);
    root._forecastDraftState=()=>({manualOverride,parameterOverrides:[...parameterOverrides],progressOverride:{...progressOverride}});
    root._forecastRestoreDraft=(meta={})=>{parameterOverrides.clear();for(const field of (Array.isArray(meta.parameterOverrides)?meta.parameterOverrides:meta.manualOverride?['conversion','direct','lock']:[]))if(['conversion','direct','lock'].includes(field))parameterOverrides.add(field);manualOverride=parameterOverrides.size>0;progressOverride={small:!!meta.progressOverride?.small,direct:!!meta.progressOverride?.direct};refreshReferences();
      for (const card of root.querySelectorAll('[data-lifecycle-reference]')) {
        const selectedByUser = [...card.querySelectorAll('[data-lifecycle-ref]')].some(control => root._forecastTouched.has(forecastDraftControlKey(control)));
        if (selectedByUser) syncReferenceWeights(root, targetState(), card);
        card._refreshLifecycleControls?.();
      }
      applySystemSuggestion();root._smallForecastUpdate?.();update();root._steadyForecastUpdate?.();root._syncParameterResets?.();activateForecastTab(state.forecastView||'result',false)};
    const referenceControls=[...root.querySelectorAll('[data-forecast-ref],[data-forecast-ref-weight],[data-lifecycle-ref],[data-lifecycle-weight]')];
    referenceControls.forEach((control,index)=>{
      const label=control.closest('label'),isSelect=control.tagName==='SELECT',slot=Number(control.dataset.refSlot||0);
      const name=(slot?'辅助':'主')+(isSelect?'参考车型':'参考权重');
      const wrapper=document.createElement('span');wrapper.className='forecast-field-control';control.before(wrapper);wrapper.append(control);
      const unit=wrapper.nextElementSibling;if(unit?.tagName==='SMALL'&&unit.textContent.trim()==='%')wrapper.append(unit);
      control.id=control.id||'forecast-reference-'+index;control.setAttribute('aria-label',name);label?.setAttribute('for',control.id);
      if (!isSelect) return;
      const button=document.createElement('button');button.type='button';button.className='forecast-reference-reset';button.textContent='恢复';
      button.setAttribute('aria-label','恢复'+name+'的系统推荐值');button.title='仅恢复此项，其他参考及手调权重保留';wrapper.append(button);
      button.onclick=event=>{
        event.preventDefault();event.stopPropagation();if(control.disabled)return;
        root._forecastTouched.delete(forecastDraftControlKey(control));
        // Reuse today's recommendation logic, but keep every unrelated manual control intact.
        const currentCard = control.closest('.forecast-ref-card');
        const others=forecastDraftControls(root).filter(item=>item!==control &&
          !(currentCard.contains(item) && item.matches('[data-forecast-ref-weight],[data-lifecycle-weight]')))
          .map(item=>({item,value:item.value,checked:item.checked}));
        control.value='';
        if(control.dataset.forecastRef!==undefined)refreshReferences();
        else if(control.dataset.lifecycleRef.startsWith('small-'))root._smallForecastRefreshReferences?.();
        else root._steadyForecastRefreshReferences?.();
        others.forEach(({item,value,checked})=>{item.value=value;if(item.type==='checkbox')item.checked=checked});
        const card=control.closest('.forecast-ref-card'),matching=[...card.querySelectorAll('[data-forecast-chart-ref],[data-lifecycle-chart-ref]')].find(item=>item.value===control.value);
        if(matching&&!matching.disabled){matching.checked=true;root._forecastTouched.add(forecastDraftControlKey(matching));}
        root.querySelectorAll('[data-forecast-task]').forEach(card=>updateWeightSummary(card));
        updatePickerCount(card);card._refreshLifecycleControls?.();
        applySystemSuggestion();root._smallForecastUpdate?.();update();root._syncParameterResets?.();
        root.dataset.forecastDirty='true';const saved=captureForecastDraft(),feedback=(root._forecastToolbar || root).querySelector('[data-forecast-feedback]');
        if(feedback){feedback.dataset.state=saved?'success':'loading';feedback.querySelector('span').textContent=name+'已恢复'+(saved?' · 本机已保存':' · 保存失败');}
      };
    });
    const weightEditors = [...root.querySelectorAll('[data-bridge-stage]')].map(panel => {
      const batch = panel.querySelector('[data-bridge-control="weights"]');
      const days = [...panel.querySelectorAll('[data-bridge-day]')];
      const defaults = window.ForecastMath.defaultBridgeWeights(days.length);
      const tokens = () => window.ForecastMath.bridgeWeightTokens(batch.value);
      days.forEach((day, index) => {
        day.oninput = () => {
          if (day.validity.badInput) return;
          const values = tokens();
          // A change to day two alone preserves the system weight for day one.
          while (values.length < index) values.push(String(defaults[values.length]));
          if (!day.value && values.length <= index + 1) {
            values.splice(index);
            while (values.length && Number(values.at(-1)) === defaults[values.length - 1]) values.pop();
          } else {
            values[index] = day.value || String(defaults[index]);
          }
          batch.value = values.join(', ');
          batch.dispatchEvent(new Event('input', {bubbles:true}));
        };
      });
      return () => {
        const values = tokens();
        days.forEach((day, index) => {
          const value = values[index] ?? '';
          if (day.value !== value && !(document.activeElement === day && day.validity.badInput)) {
            day.value = value && Number.isFinite(Number(value)) ? String(Number(value)) : '';
          }
        });
        panel.querySelector('[data-bridge-tail]').textContent = values.length > 2
          ? `已设置前 ${values.length} 天` : '第3天起默认 1';
      };
    });
    const resetControls=[...root.querySelectorAll('[data-forecast-input],[data-bridge-control],[data-small-input]')].filter(control=>!(control.tagName==='INPUT'&&control.type==='hidden'));
    resetControls.forEach((control,index)=>{
      const label=control.closest('label'),name=[...(label?.childNodes||[])].filter(node=>node.nodeType===Node.TEXT_NODE).map(node=>node.textContent.trim()).filter(Boolean).join(' ')||control.dataset.forecastInput||control.dataset.bridgeControl;
      const wrapper=document.createElement('span');wrapper.className='forecast-field-control';control.before(wrapper);wrapper.append(control);
      const unit=wrapper.nextElementSibling;if(unit?.tagName==='SMALL'&&['%','倍','份','单'].includes(unit.textContent.trim()))wrapper.append(unit);
      control.id=control.id||`forecast-parameter-${index}`;control.setAttribute('aria-label',name);label?.setAttribute('for',control.id);
      const button=document.createElement('button');button.type='button';button.className='forecast-field-reset';button.textContent='恢复';button.setAttribute('aria-label',`恢复${name}的系统推荐值`);button.title='仅恢复此项，其他人工设置保留';wrapper.append(button);
      button.onclick=event=>{
        event.preventDefault();event.stopPropagation();if(control.readOnly||control.disabled)return;
        const field=control.dataset.forecastInput;
        root._forecastTouched.delete(forecastDraftControlKey(control));
        if(['conversion','direct','lock'].includes(field))setOverride(field,false);
        else if(field==='progressSmallCompletion')progressOverride.small=false;
        else if(field==='progressDirectCompletion')progressOverride.direct=false;
        else if(control.tagName==='SELECT')control.value=[...control.options].find(option=>option.defaultSelected)?.value||'';
        else control.value=field==='small'?Number(actualForTarget(targetState())?.total_small??findTarget(targetState().name)?.small??0):control.defaultValue;
        applySystemSuggestion();root._smallForecastUpdate?.();update();root.dataset.forecastDirty='true';
        const saved=captureForecastDraft(),feedback=(root._forecastToolbar || root).querySelector('[data-forecast-feedback]');
        if(feedback){feedback.dataset.state=saved?'success':'loading';feedback.querySelector('span').textContent=saved?'此项已恢复 · 本机已保存':'此项已恢复 · 保存失败';}
      };
    });
    root._syncParameterResets=()=>{
      resetControls.forEach(control=>{
        const wrapper=control.closest('.forecast-field-control');
        wrapper.querySelector('button').disabled=control.readOnly||control.disabled;
        const field=control.dataset.forecastInput;
        let overridden=false;
        if(field&&['conversion','direct','lock'].includes(field))overridden=parameterOverrides.has(field);
        else if(field==='progressSmallCompletion')overridden=!!progressOverride.small;
        else if(field==='progressDirectCompletion')overridden=!!progressOverride.direct;
        else if(field==='small')overridden=root._forecastTouched?.has(forecastDraftControlKey(control))&&!control.readOnly;
        else overridden=root._forecastTouched?.has(forecastDraftControlKey(control));
        wrapper.dataset.overridden=String(Boolean(overridden));
      });
      referenceControls.forEach(control=>{
        if(control.tagName!=='SELECT')return;
        control.title=control.selectedOptions?.[0]?.textContent?.trim()||'';
        const wrapper=control.closest('.forecast-field-control');
        if(wrapper)wrapper.dataset.overridden=String(Boolean(root._forecastTouched?.has(forecastDraftControlKey(control))));
      });
      weightEditors.forEach(sync=>sync());
      root._syncChartScrollHints?.();
    };
    root._syncParameterResets();
    (root._forecastToolbar || root).querySelector('[data-forecast-reset]').onclick=async()=>{
      if(!window.confirm('清除当前车型在本机保存的人工参数，恢复本次数据的系统参数？外部预测导入不会删除。'))return;
      forecastDrafts.delete(root._forecastSubjectId);root.dataset.forecastDirty='false';const saved=persistForecastState();
      await renderPage();showToast(saved?'已清除当前车型草稿，恢复系统参数。':forecastStorageWarning);
    };
    let feedbackTimer;
    const reflectParameterChange=event=>{
      if(!event.target.matches(forecastDraftSelector))return;
      root._forecastTouched.add(forecastDraftControlKey(event.target));
      if(event.target.matches('[data-forecast-ref]'))event.target.closest('[data-forecast-task]')?.querySelectorAll('[data-forecast-ref],[data-forecast-chart-ref]').forEach(control=>root._forecastTouched.add(forecastDraftControlKey(control)));
      if (event.target.matches('[data-forecast-ref],[data-lifecycle-ref]')) {
        syncReferenceWeights(root,targetState(),event.target.closest('.forecast-ref-card'));
      }
      if (event.target.matches('[data-forecast-ref-weight],[data-lifecycle-weight]')) {
        const card = event.target.closest('.forecast-ref-card');
        for (const input of card.querySelectorAll('[data-forecast-ref-weight],[data-lifecycle-weight]')) {
          root._forecastTouched.add(forecastDraftControlKey(input));
        }
      }
      root._syncParameterResets?.();
      root.dataset.forecastDirty='true';root.setAttribute('aria-busy','true');
      const feedback=(root._forecastToolbar || root).querySelector('[data-forecast-feedback]');if(feedback){feedback.dataset.state='loading';feedback.querySelector('span').textContent='正在应用参数…'}
      clearTimeout(feedbackTimer);feedbackTimer=setTimeout(()=>{
        if(!root.isConnected)return;
        root.setAttribute('aria-busy','false');
        const saved=captureForecastDraft();if(feedback){feedback.dataset.state=saved?'success':'loading';feedback.querySelector('span').textContent=saved?'已应用 · 本机已保存':'已应用 · 保存失败';feedback.title=saved?'只保留人工修改项；刷新可恢复。未修改参数和真实订单仍跟随生成数据。':forecastStorageWarning}
      },220);
    };
    for (const eventType of ['input', 'change']) {
      root.addEventListener(eventType, reflectParameterChange, true);
      root._forecastNavSettings?.addEventListener(eventType, reflectParameterChange, true);
    }
    root.addEventListener('click',event=>{
      const button=event.target.closest('[data-forecast-ref-quick]');if(!button)return;
      button.closest('[data-forecast-task]').querySelectorAll('[data-forecast-chart-ref]').forEach(control=>root._forecastTouched.add(forecastDraftControlKey(control)));
      root.dataset.forecastDirty='true';const saved=captureForecastDraft(),feedback=(root._forecastToolbar || root).querySelector('[data-forecast-feedback]');
      if(feedback){feedback.dataset.state=saved?'success':'loading';feedback.querySelector('span').textContent=saved?'已应用 · 本机已保存':'已应用 · 保存失败';feedback.title=forecastStorageWarning||'刷新后可恢复人工设置。'}
    });
    if(forecastStorageWarning){const feedback=(root._forecastToolbar || root).querySelector('[data-forecast-feedback]');feedback.dataset.state='loading';feedback.querySelector('span').textContent='本机保存不可用';feedback.title=forecastStorageWarning;}
  }
