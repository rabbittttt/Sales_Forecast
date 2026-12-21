(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ForecastMath = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_COMPLETION_FLOOR = 0.005;

  // Preserve the distinction between a real zero and unavailable evidence.
  function observedQuantity(value) {
    if (value === null || value === undefined || typeof value === 'boolean' ||
        (typeof value === 'string' && !value.trim())) return NaN;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : NaN;
  }

  function observedRatio(numerator, denominator) {
    const top = observedQuantity(numerator), bottom = observedQuantity(denominator);
    return bottom > 0 ? top / bottom : NaN;
  }

  function observedRate(value) {
    const rate = observedQuantity(value);
    return rate <= 1 ? rate : NaN;
  }

  // A missing ratio is not a zero observation. Normalize only usable weights.
  function weightedObserved(rows, fallback = NaN) {
    const usable = (rows || []).filter(row => row.value !== null && row.value !== undefined &&
      !(typeof row.value === 'string' && !row.value.trim()) && typeof row.value !== 'boolean' && Number.isFinite(Number(row.value)) && Number(row.weight) > 0);
    const weight = usable.reduce((sum, row) => sum + Number(row.weight), 0);
    if (weight) return usable.reduce((sum, row) => sum + Number(row.value) * Number(row.weight), 0) / weight;
    return fallback === null || fallback === undefined || fallback === '' ? NaN : Number(fallback);
  }

  function referenceParameter(rows, field, fallback = NaN) {
    const labels = {conversion:'小订转化率', direct_share:'直接大定占比', lock_rate:'大定到锁单率', net_rate:'留存大定率', cancel_rate:'退订率'};
    const used = [], excluded = [];
    for (const row of rows || []) {
      if (!row.item || !(Number(row.weight) > 0)) continue;
      const raw = row.item[field], value = weightedObserved([{value:raw, weight:1}]);
      const invalid = !Number.isFinite(value) || value < 0 || value > 1 ||
        (field === 'direct_share' && value === 1) ||
        String(row.item.quality_issues || '').includes(labels[field] || field);
      (invalid ? excluded : used).push({...row, value});
    }
    const weight = used.reduce((sum, row) => sum + Number(row.weight), 0);
    return {value:weightedObserved(used, excluded.length ? NaN : fallback),
      used:used.map(row => ({...row, effectiveWeight:Number(row.weight)/weight})), excluded};
  }

  // Editable windows change date alignment, never the dates of actual orders.
  function dateNumber(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return NaN;
    const stamp = Date.parse(value+'T00:00:00Z');
    return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0,10) === value ? stamp : NaN;
  }

  function positiveDays(value) {
    const count = Number(value);
    return typeof value !== 'boolean' && Number.isSafeInteger(count) && count > 0 ? count : 0;
  }

  function shiftCalendarDate(start, count) {
    const first=dateNumber(start), days=positiveDays(count);
    if(!Number.isFinite(first)||!days)return '';
    const last=new Date(first+(days-1)*86400000);
    if(!Number.isFinite(last.getTime()))return '';
    const value=last.toISOString().slice(0,10);
    return Number.isFinite(dateNumber(value))?value:'';
  }

  // UTC date-only arithmetic: the contract matches Python's calendar dates,
  // independently of browser timezone/DST. Explicit conflicting ends never fall back.
  function launchStage({launchDate='', endDate='', days=0} = {}, today) {
    const start = dateNumber(launchDate), current = dateNumber(today), count = positiveDays(days);
    const unknown = label => ({key:'unknown',label,day:0,days:0,start:Number.isFinite(start)?launchDate:'',end:''});
    if (!Number.isFinite(start)) return unknown('时间缺失');
    if (endDate && !Number.isFinite(dateNumber(endDate))) return unknown('首销结束日期无效');
    const finish = endDate || shiftCalendarDate(launchDate,count);
    const end = dateNumber(finish);
    if (end < start) return {...unknown('首销窗口冲突'),end:endDate};
    if (!Number.isFinite(end)) return unknown('首销截止日期与天数缺失');
    if (!Number.isFinite(current)) return unknown('判定日期无效');
    const span = (end-start)/86400000+1;
    const key = current < start ? 'before' : current > end ? 'ended' : 'active';
    return {key,label:{before:'首销期未开始',active:'首销期进行中',ended:'首销期已结束'}[key],
      day:key==='before'?0:key==='ended'?span:(current-start)/86400000+1,days:span,start:launchDate,end:finish};
  }

  function smallStage({smallStartDate='', smallEndDate='', hasSmall} = {}, today) {
    const start = dateNumber(smallStartDate), end = dateNumber(smallEndDate), current = dateNumber(today);
    const unknown = label => ({key:'unknown',label,day:0,days:0});
    if (hasSmall === false) return {key:'not_applicable',label:'无小订阶段',day:0,days:0};
    if (hasSmall === null && !smallStartDate && !smallEndDate) return unknown('小订日期待定');
    if (!Number.isFinite(start)) return unknown('小订时间缺失');
    if (!Number.isFinite(end)) return unknown('小订结束日期缺失');
    if (end < start) return unknown('小订窗口冲突');
    if (!Number.isFinite(current)) return unknown('判定日期无效');
    const days=(end-start)/86400000+1,key=current<start?'before':current===start?'d1':current>end?'ended':'active';
    return {key,label:{before:'小订D1未到',d1:'小订D1进行中',active:'小订D1已过',ended:'小订期已结束'}[key],
      day:key==='before'?0:key==='ended'?days:(current-start)/86400000+1,days};
  }

  // Known date/row checks are reevaluated against editable windows below.
  // Unknown codes and legacy unstructured errors fail closed, without parsing prose.
  function sourceBlockingIssues(issues, legacyErrors = [], windowChanged = false) {
    if (!Array.isArray(issues)) return legacyErrors.map(message=>({code:'LEGACY_SOURCE_ERROR',message}));
    const live = new Set(['COMPLETED_DAYS_MISSING','COMPLETED_DAYS_INVALID','TOTAL_SMALL_REQUIRED']);
    const windowCodes = new Set(['LAUNCH_START_INVALID','LAUNCH_DAYS_INVALID','LAUNCH_WINDOW_UNMAINTAINED','LAUNCH_STAGE_UNKNOWN','ACTUAL_START_MISMATCH']);
    return issues.filter(issue=>!live.has(issue.code)&&!(windowChanged&&windowCodes.has(issue.code)));
  }

  function launchRowIssues(rows, ended = false) {
    const valid = value => value!==null&&value!==undefined&&String(value).trim()!==''&&typeof value!=='boolean'&&Number.isFinite(Number(value))&&Number(value)>=0;
    const issues=[];
    for (const row of rows || []) {
      if (!valid(row.gross)) {issues.push({code:'GROSS_INVALID',date:row.date,fields:['gross']});continue;}
      const present = value => value!==null&&value!==undefined&&String(value).trim()!=='';
      if (!ended && present(row.small_to_big) && present(row.direct) &&
          (!valid(row.small_to_big)||!valid(row.direct)||Math.abs(Number(row.small_to_big)+Number(row.direct)-Number(row.gross))>Math.max(1,Math.abs(Number(row.gross))*.005)))
        issues.push({code:'COMPONENTS_INCONSISTENT',date:row.date,fields:['gross','small_to_big','direct']});
    }
    return issues;
  }

  // Launch terminal arithmetic has one owner; no DOM or source-reading dependencies.
  function launchParameterTerminal({rawDataError,endedComplete,componentsReady,hasSmall,small,baseConversion,baseShare,directD1,d1Ratio,actualSmall,actualDirect,actualGross,anchorSmall,anchorDirect}) {
    const available=!rawDataError&&(endedComplete||(componentsReady&&(hasSmall?(Number.isSafeInteger(small)&&small>0&&baseConversion>0&&baseConversion<=1&&baseShare>=0&&baseShare<1):(directD1>0&&d1Ratio>0))));
    const rawSmall=available&&hasSmall?small*baseConversion:0,rawDirect=available?(hasSmall?rawSmall*baseShare/(1-baseShare):directD1/d1Ratio):0;
    const totalSmall=endedComplete?actualSmall:available?Math.max(rawSmall,anchorSmall):0,totalDirect=endedComplete?actualDirect:available?Math.max(rawDirect,anchorDirect):0;
    const quantityError=available&&!endedComplete&&![totalSmall,totalDirect,totalSmall+totalDirect].every(value=>Number.isFinite(value)&&value>=0&&value<=Number.MAX_SAFE_INTEGER)?'预测数量超出可计算范围，请核对总小订及转化参数':'';
    return {available:available&&!quantityError,quantityError,rawSmall,rawDirect,small:totalSmall,direct:totalDirect,gross:endedComplete?actualGross:totalSmall+totalDirect,
      adjusted:!endedComplete&&available&&(totalSmall>rawSmall+.5||totalDirect>rawDirect+.5)};
  }

  function launchProgressTerminal({rawDataError,historyComplete,endedComplete,d1Unavailable,componentsReady,effectiveDays,hasSmall,smallCompletion,directCompletion,actualSmall,actualDirect,actualGross,anchorSmall,anchorDirect}) {
    const validCompletion = value => Number.isFinite(value) && value > 0 && value <= 1;
    const available=!rawDataError&&historyComplete&&(endedComplete||(!d1Unavailable&&componentsReady&&effectiveDays>0&&anchorSmall+anchorDirect>0&&(!hasSmall||validCompletion(smallCompletion))&&validCompletion(directCompletion)));
    const small=endedComplete?actualSmall:!hasSmall?0:available?Math.max(anchorSmall,anchorSmall/smallCompletion):0,direct=endedComplete?actualDirect:available?Math.max(anchorDirect,anchorDirect/directCompletion):0;
    const quantityError=available&&!endedComplete&&![small,direct,small+direct].every(value=>Number.isFinite(value)&&value>=0&&value<=Number.MAX_SAFE_INTEGER)?'预测数量超出可计算范围，请核对同期完成率':'';
    return {available:available&&!quantityError,quantityError,small,direct,gross:endedComplete?actualGross:small+direct};
  }

  function launchSmallInput(raw) {
    const supplied = raw !== null && raw !== undefined && String(raw).trim() !== '';
    const value = supplied ? observedQuantity(raw) : NaN;
    const error = supplied && !Number.isSafeInteger(value)
      ? '总小订须为可安全计算的非负整数，请核对输入' : '';
    return {supplied, value:error?NaN:value, error};
  }

  // A blank D1 means automatic; a deliberate zero is still a manual count.
  function launchD1Input(raw) {
    const supplied = raw !== null && raw !== undefined && String(raw).trim() !== '';
    const value = supplied ? observedQuantity(raw) : NaN;
    const error = supplied && !Number.isSafeInteger(value)
      ? 'D1预测大定须为非负整数，请修正或清空恢复系统推荐' : '';
    return {supplied, value:error?NaN:value, error};
  }

  // Empty overrides restore the reference; invalid nonempty overrides must not
  // silently fall back or be used as divisors. Manual values retain their precision.
  function launchCompletion(reference, manual, overridden = false) {
    const supplied = overridden && manual !== null && manual !== undefined && String(manual).trim() !== '';
    const value = supplied ? observedQuantity(manual) / 100 : observedQuantity(reference);
    return value > 0 && value <= 1 ? value : NaN;
  }

  function forecastWindows(configured = {}, values = {}) {
    const shift = shiftCalendarDate;
    const launchDate = values.launchDate ?? configured.launch_date ?? '';
    const days = positiveDays(values.days ?? configured.days ?? configured.launch_days);
    const smallStartDate = values.smallStartDate ?? configured.small_start_date ?? '';
    const smallDays = positiveDays(values.smallDays ?? configured.small_days);
    const launchChanged = launchDate !== (configured.launch_date || '') || days !== Number(configured.days ?? configured.launch_days ?? 0);
    const smallChanged = smallStartDate !== (configured.small_start_date || '') || smallDays !== Number(configured.small_days || 0);
    const endDate = launchChanged ? shift(launchDate, days) : configured.end_date || shift(launchDate, days);
    const smallEndDate = smallChanged ? shift(smallStartDate, smallDays) : configured.small_end_date || '';
    return {launchDate, days, endDate, smallStartDate, smallDays, smallEndDate,
      steadyStartDate: launchChanged ? shift(endDate, 2) : configured.steady_start_date || shift(endDate, 2),
      launchChanged, smallChanged};
  }

  function protectCompletion(rawValue, floor = DEFAULT_COMPLETION_FLOOR) {
    const raw = Number(rawValue);
    const minimum = Number(floor);
    if (!Number.isFinite(raw) || raw <= 0 || raw > 1) {
      return { raw, applied: NaN, clamped: false, valid: false, reason: '完成率缺失或超出0%~100%' };
    }
    const safeFloor = Number.isFinite(minimum) && minimum > 0 ? Math.min(minimum, 1) : 0;
    const applied = Math.min(Math.max(raw, safeFloor), 1);
    return {
      raw,
      applied,
      clamped: applied !== raw,
      valid: true,
      reason: applied !== raw ? `原始完成率过低，按${(safeFloor * 100).toFixed(1)}%安全下限计算` : '',
    };
  }

  function distributeInteger(total, weights) {
    const integer = Math.max(Math.round(Number(total) || 0), 0);
    if (!weights.length || !Number.isSafeInteger(integer)) return [];
    const clean = weights.map(weight => Math.max(Number(weight) || 0, 0));
    const sum = clean.reduce((left, right) => left + right, 0);
    const normalized = sum > 0
      ? clean.map(weight => weight / sum)
      : clean.map(() => 1 / clean.length);
    const quotas = normalized.map(weight => integer * weight);
    const values = quotas.map(Math.floor);
    const remainder = integer - values.reduce((left, right) => left + right, 0);
    const order = quotas
      .map((value, index) => ({ index, fraction: value - values[index] }))
      .sort((left, right) => right.fraction - left.fraction || left.index - right.index);
    // Floating-point residue must never determine loop length. Keep work
    // bounded by the number of dates even near the safe-integer boundary.
    if (remainder > 0) {
      const each = Math.floor(remainder / order.length), extra = remainder % order.length;
      order.forEach((entry, index) => { values[entry.index] += each + (index < extra ? 1 : 0); });
    } else if (remainder < 0) {
      let excess = -remainder;
      for (const entry of [...order].reverse()) {
        const take = Math.min(excess, values[entry.index]);
        values[entry.index] -= take; excess -= take;
      }
    }
    return values;
  }

  function genericDailyShape(index) {
    const dayIndex = Math.max(Math.round(Number(index) || 0), 0);
    return dayIndex === 0 ? 1 : 0.5 / Math.pow(Math.max(dayIndex, 1), 0.72);
  }

  function genericHourlyCompletion(hour) {
    const currentHour = Math.max(Math.min(Math.round(Number(hour) || 0), 23), 0);
    return Math.min((currentHour + 1) / 24, 1);
  }

  function isKnownAttribute(value) {
    const normalized = String(value == null ? '' : value).trim();
    return Boolean(normalized) && !['未维护', '待维护', '未知', '缺失', '—', '-'].includes(normalized);
  }

  function energySimilarity(left, right) {
    const energySet = value => new Set(String(value ?? '').split(/[\s/、,，+|]+/).filter(isKnownAttribute));
    const a = energySet(left), b = energySet(right);
    if (!a.size || !b.size) return NaN;
    const shared = [...a].filter(k => b.has(k)).length;
    return .55 + .45 * shared / (a.size + b.size - shared);
  }

  function closeness(leftValue, rightValue) {
    const left = Number(leftValue);
    const right = Number(rightValue);
    if (!Number.isFinite(left) || !Number.isFinite(right) || left <= 0 || right <= 0) return NaN;
    return Math.min(left, right) / Math.max(left, right);
  }

  // Coverage uses the original weights. Missing observations must never
  // multiply a vehicle attribute's contribution, even early in a campaign.
  function scoredEvidence(parts, minimumEvidence = 1) {
    const usable = parts.filter(p => Number.isFinite(p.value) && p.weight > 0);
    const attribute = p => p.key === 'series' || p.key === 'price';
    let fixed = 0, other = 0;
    for (const part of usable) {
      if (attribute(part)) fixed += part.weight;
      else other += part.weight;
    }
    const factor = other > 0 ? Math.max(0, 1 - fixed) / other : 0;
    let score = 0;
    const scored = usable.map(part => {
      const appliedWeight = attribute(part) ? part.weight : part.weight * factor;
      const points = part.value * appliedWeight;
      score += points;
      return {...part, appliedWeight, contribution:points * 100};
    });
    const required = Math.max(Math.round(Number(minimumEvidence) || 0), 1);
    return {
      parts:scored, score, effectiveWeight:fixed + other,
      evidenceCount:scored.length, minimumEvidence:required, eligible:scored.length >= required,
    };
  }

  // Use one ceiling per target and task. Missing evidence contributes half its
  // weight but cannot raise coverage or satisfy an automatic selection gate.
  function fixedWeightEvidence(parts, configuredWeight) {
    const ceiling = Number.isFinite(configuredWeight) && configuredWeight > 0 ? configuredWeight : 0;
    const scored = [];
    let score = 0, effectiveWeight = 0;
    if (ceiling) for (const part of parts) {
      const {weight, value} = part;
      if (!Number.isFinite(value) || !Number.isFinite(weight) || weight <= 0) continue;
      effectiveWeight += weight;
      score += value * weight;
      scored.push({...part, appliedWeight:weight, contribution:value * weight * 100});
    }
    const gap = ceiling - effectiveWeight;
    const missingWeight = gap > 1e-12 ? gap : 0;
    return {parts:scored, score:score + missingWeight / 2, configuredWeight:ceiling,
      effectiveWeight, missingWeight, neutralPoints:missingWeight * 50,
      coverage:ceiling ? Math.min(1, effectiveWeight / ceiling) : 0};
  }

  // A series is deliberately less specific than the identity used to exclude
  // the target itself. Keep the brand and model suffixes (e.g. S9 vs S9T).
  function vehicleIdentity(record) {
    const name = String(record.primary_generation || record.generation || record.name || record.model || '').trim();
    const normalized = name.normalize('NFKC').replace(/\s+/g, '').toUpperCase();
    const year = normalized.match(/(20\d{2})年?款/);
    const series = normalized.replace(/20\d{2}年?款/, '');
    return {name, year:year?.[1], series:isKnownAttribute(series) ? series : ''};
  }

  function vehicleMatch(target, item) {
    const left = vehicleIdentity(target), right = vehicleIdentity(item);
    const sameSeries = Boolean(left.series && left.series === right.series);
    const sameSeriesYear = Boolean(sameSeries && left.year && right.year && left.year !== right.year);
    const parts = [];
    if (left.series && right.series) {
      const value = sameSeriesYear ? 1 : sameSeries ? .65 : 0;
      parts.push({key:'series', value, current:left.name, reference:right.name, evidence:left.name + ' ↔ ' + right.name});
    }
    const a = target.price_yuan, b = item.price_yuan;
    if (Number.isFinite(a) && a > 0 && Number.isFinite(b) && b > 0) {
      const current = a / 10000 + ' 万元', reference = b / 10000 + ' 万元';
      parts.push({key:'price', value:closeness(a,b), current, reference, evidence:current + ' ↔ ' + reference});
    }
    return {sameSeriesYear, parts};
  }

  const vehicleScoreRules = Object.freeze([
    {key:'series', label:'车系与年款', weight:.05, rule:'按配置权重封顶。同车系不同年款 100%，同车系其他版本 65%，不同车系 0%。'},
    {key:'price', label:'价格相似度', weight:.08, rule:'按配置权重封顶。两车起售价取低价除以高价。', missing:'任一方缺价时不计分。'},
  ]);

  function addVehicleEvidence(parts, target, item, weights) {
    for (const part of vehicleMatch(target, item).parts) {
      const weight = weights[part.key];
      if (weight > 0) parts.push({...part, weight});
    }
  }

  const vehicleWeights = Object.fromEntries(vehicleScoreRules.map(({key,weight})=>[key,weight]));
  const smallScoreWeights = Object.freeze({
    slope:.40, d1:.205, size:.165, tier:.04, node:.025, energy:.015, days:.02, ...vehicleWeights,
  });

  function smallScoreObservation(target, today, actual, history, generatedAt) {
    const stamp = String(generatedAt || '').match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):/);
    const asOf = stamp && stamp[1] < today ? stamp[1] : today;
    const stage = smallStage(target, asOf);
    const completedOrders = [];
    if (target.hasSmall === false || target.windowInputErrors?.small || ['unknown','before'].includes(stage.key))
      return {completedOrders,asOf};

    if (stage.key !== 'd1') {
      const daily = (actual?.small_daily_days || []).map(row => ({date:row.date, orders:observedQuantity(row.orders)}));
      const fallback = history?.daily_actual === true && (history.small_start_date || history.dates?.[0]) === target.smallStartDate
        ? (history.dates || []).map((date,i) => ({date, orders:observedQuantity(history.daily_orders?.[i])})) : [];
      const checked = completedSmallOrderDays(target.smallStartDate,target.smallEndDate,asOf,daily,fallback);
      for (const row of checked.rows) {
        if (row.label !== 'D'+(completedOrders.length+1)) break;
        completedOrders.push(row.orders);
      }
      return {completedOrders,asOf};
    }

    const day = (actual?.small_hourly_days || []).find(row => row.date === target.smallStartDate);
    if (!day || day.hourly_valid === false) return {completedOrders,asOf};
    const closedHours = (day.hours || []).filter(row => !stamp || stamp[1] !== asOf || row.hour < Number(stamp[2]));
    const start = releaseHourForTarget(target,'small',closedHours);
    if (start < 0) return {completedOrders,asOf};
    const quantities = new Map();
    for (const row of closedHours) {
      if (!Number.isInteger(row.hour) || row.hour < 0 || row.hour > 23 || quantities.has(row.hour)) return {completedOrders,asOf};
      quantities.set(row.hour,observedQuantity(row.orders));
    }
    let elapsed=0, orders=0;
    for (let hour=start; hour<24 && Number.isFinite(quantities.get(hour)); hour++) {
      orders+=quantities.get(hour);
      elapsed++;
    }
    return elapsed ? {completedOrders,asOf,d1Hours:{elapsed,orders}} : {completedOrders,asOf};
  }

  // Dates in older reports can be sparse. Keep each observation on its own release day.
  function smallReferenceDailyPrefix(item, count, asOf) {
    if (item.daily_actual === false || !count) return [];
    const daily = item.daily_orders || [], dates = item.dates || [];
    const start = dateNumber(item.small_start_date || dates[0]);
    if (!dates.length && item.daily_actual !== true) return [];
    const byDate = new Map();
    for (const [i,date] of dates.entries()) byDate.set(date,byDate.has(date)?NaN:observedQuantity(daily[i]));
    const prefix = [];
    for (let i=0; i<count && i<daily.length; i++) {
      if (Number(item.days)>0 && i>=Number(item.days)) break;
      const date = Number.isFinite(start)?new Date(start+i*86400000).toISOString().slice(0,10):'';
      if ((asOf && date>=asOf) || (item.small_end_date && date>item.small_end_date)) break;
      const value = dates.length ? byDate.get(date) : observedQuantity(daily[i]);
      if (!Number.isFinite(value)) break;
      prefix.push(value);
    }
    return prefix;
  }

  function smallReferenceHourlyCount(item, d1, elapsed) {
    const start=smallHourlyStart(item), last=start+elapsed-1, curve=item.small_hourly_curve || [];
    const total=observedQuantity(item.small_hourly_total ?? d1);
    if (!Number.isFinite(total) || start<0 || !Number.isInteger(elapsed) || elapsed<1 || last>23 || curve.length!==24) return NaN;
    // The original curve is cumulative by wall-clock hour and validated against a full D1.
    // Subtract pre-release sales and keep the candidate's own D1 denominator.
    // Some older curves use blanks before the first trading hour.
    const preRelease=curve.slice(0,start);
    const prior=preRelease.every(value=>value==null || value===0)?0:observedRate(curve[start-1]);
    const end=observedRate(curve[last]);
    return end>=prior && observedRate(curve[23])===1 ? Math.round(total*(end-prior)) : NaN;
  }

  // Preserve the measured volume while stretching only the middle of a closed reference window.
  function alignedSmallCumulative(reference, sourceDays, targetDays, n, complete) {
    if (sourceDays === targetDays || n <= 2) {
      return reference.length >= n ? reference.slice(0,n).reduce((a,b)=>a+b,0) : NaN;
    }
    if (!complete || sourceDays < 5 || targetDays < 5 || reference.length !== sourceDays) return NaN;
    let total=0;
    const curve=reference.map(value=>(total+=value));
    if (total === 0) return 0;
    const fraction=stretchCompletion(curve,targetDays)[n-1];
    return Number.isFinite(fraction) ? total*fraction : NaN;
  }

  // Inputs are age-indexed actual quantities (D1 at index 0), already cut off at
  // each event's last closed day. Gaps end the usable prefix; zero is observed.
  function dailySlopePairs({current, reference, currentDays, referenceDays, currentFactor, referenceFactor}, fullWindow) {
    const targetDays=positiveDays(currentDays), sourceDays=positiveDays(referenceDays);
    if (!targetDays || !sourceDays) return [];

    function completeDays(values, horizon) {
      const end=Math.min(values.length,horizon);
      for (let i=0; i<end; i++) {
        if (!Number.isFinite(observedQuantity(values[i]))) return i;
      }
      return end;
    }
    const n=completeDays(current,targetDays), m=completeDays(reference,sourceDays);
    if (n<2 || m<2) return [];

    function ratio(values, i, factor) {
      const previousFactor=factor(i-1), dayFactor=factor(i);
      if (!(Number.isFinite(previousFactor) && previousFactor>0 && Number.isFinite(dayFactor) && dayFactor>0)) return NaN;
      return observedRatio(values[i]/dayFactor, values[i-1]/previousFactor);
    }
    const pairs=[];
    // The opening D2/D1 pair always matches by age, even for a short campaign.
    // Later pairs align the final two days by distance to closing.
    const first = fullWindow ? 1 : Math.max(2, n - 3);
    for (let i=first; i<n; i++) {
      const closing = i > 1 && i >= targetDays - 2;
      const j = closing ? sourceDays - (targetDays - i) : i;
      if (j >= m) continue;
      if (i > 1 && (j < 2 || (!closing && j >= sourceDays - 2))) continue;
      const left=ratio(current,i,currentFactor), right=ratio(reference,j,referenceFactor);
      if (!Number.isFinite(left) || !Number.isFinite(right)) continue;
      pairs.push({i,j,left,right,similarity:left===right?1:Math.min(left,right)/Math.max(left,right)});
    }
    return pairs;
  }

  function slopeLabel(value, day) {
    return `D${day+1} ${((value-1)*100).toFixed(1)}%`;
  }

  function recentDailySlopeEvidence(input) {
    const pairs = dailySlopePairs(input, false);
    if (pairs.length<2) return null;
    const scores=pairs.map(row=>row.similarity).sort((a,b)=>a-b);
    const middle=Math.floor(scores.length/2);
    const left=pairs.map(p=>slopeLabel(p.left,p.i)).join('、');
    const right=pairs.map(p=>slopeLabel(p.right,p.j)).join('、');
    return {
      value:scores.length%2?scores[middle]:(scores[middle-1]+scores[middle])/2,
      current:left, reference:right, evidence:`${left} ↔ ${right}`,
    };
  }

  function weightedDailySlope(pairs) {
    if (!pairs.length) return null;
    // Each valid pair contributes once. Count the latest three twice, so an
    // early difference still matters when the most recent trajectories agree.
    const recent = pairs.slice(-3);
    const sum = rows => rows.reduce((total, row) => total + row.similarity, 0);
    const value = (sum(pairs) + sum(recent)) / (pairs.length + recent.length);
    const display = pairs.length > 4 ? [pairs[0], null, ...recent] : pairs;
    const left = display.map(p => p ? slopeLabel(p.left, p.i) : '…').join('、');
    const right = display.map(p => p ? slopeLabel(p.right, p.j) : '…').join('、');
    return {value, count:pairs.length, current:left, reference:right};
  }

  function smallDailySlopeEvidence(input) {
    const result = weightedDailySlope(dailySlopePairs(input, true));
    if (!result) return null;
    return {value:result.value, evidence:`D1起共${result.count}组 · ${result.current} ↔ ${result.reference}`};
  }

  function launchDailySlopeEvidence(input) {
    // D2/D1 is already scored separately in the launch structure.
    const result = weightedDailySlope(dailySlopePairs(input, true).filter(pair => pair.i > 1));
    if (!result) return null;
    return {...result, strength:Math.min(result.count, 3) / 3,
      evidence:`共${result.count}组 · ${result.current} ↔ ${result.reference}`};
  }

  // Both sides must describe the same closed D1…Dn prefix. Do not stretch
  // a shorter reference to Dn or use a terminal rate to fill missing days.
  function launchCumulativeRate(n, quantities, denominator) {
    if (!Number.isInteger(n) || n < 3) return NaN;
    const share = Array.isArray(denominator);
    let sum = 0, total = share ? 0 : observedQuantity(denominator);
    for (let i=0; i<n; i++) {
      const quantity = observedQuantity(quantities?.[i]);
      if (!Number.isFinite(quantity)) return NaN;
      if (share) {
        const gross = observedQuantity(denominator[i]);
        if (!(gross >= quantity)) return NaN;
        total += gross;
      }
      sum += quantity;
    }
    return sum <= total ? observedRatio(sum,total) : NaN;
  }

  // Equal windows need only the D1…Dn prefix. A different time scale requires
  // a complete, already closed source and enough days for both end anchors.
  function alignedLaunchCumulative(values, sourceDays, targetDays, n, closedDays, gross) {
    const source = positiveDays(sourceDays), target = positiveDays(targetDays);
    if (!source || !target || !Number.isInteger(n) || n < 1 || n > target) return [];
    const resize = source !== target, needed = resize ? source : n;
    if (resize && Math.min(source, target) < 5) return [];
    if (!Array.isArray(values) || values.length < needed || positiveDays(closedDays) < needed) return [];
    let total = 0;
    const cumulative = [];
    for (let i = 0; i < needed; i++) {
      const amount = observedQuantity(values[i]);
      if (!Number.isFinite(amount) || (gross && !(observedQuantity(gross[i]) >= amount))) return [];
      cumulative.push(total += amount);
    }
    if (!resize) return cumulative;
    if (total === 0) return Array(n).fill(0);
    return stretchCompletion(cumulative, target).slice(0, n).map(fraction => fraction * total);
  }

  function alignedLaunchDaily(values, sourceDays, targetDays, n, closedDays) {
    const curve = alignedLaunchCumulative(values, sourceDays, targetDays, n, closedDays);
    return curve.map((value, i) => value - (i ? curve[i-1] : 0));
  }

  function alignedLaunchRate(n, values, denominator, sourceDays, targetDays, closedDays) {
    if (n < 3) return NaN;
    const gross = Array.isArray(denominator) ? denominator : null;
    const amount = alignedLaunchCumulative(values, sourceDays, targetDays, n, closedDays, gross).at(-1);
    if (!Number.isFinite(amount)) return NaN;
    if (!gross) return observedRate(observedRatio(amount, denominator));
    // Interpolate cumulative counts on the same date grid, never daily shares.
    // Pointwise containment was checked above, so clamp only round-off at 1.
    const total = alignedLaunchCumulative(gross, sourceDays, targetDays, n, closedDays).at(-1);
    return Math.min(1, observedRatio(amount, total));
  }

  // Locks can lag their original orders. Compare equal ages and validate the
  // cumulative ratio, without requiring each day's outcomes to fit that day's orders.
  function launchOutcomeRate(n, values, gross) {
    if (!Number.isInteger(n) || n < 1 || !Array.isArray(values) || !Array.isArray(gross)) return NaN;
    let amount = 0, total = 0;
    for (let i = 0; i < n; i++) {
      amount += observedQuantity(values[i]);
      total += observedQuantity(gross[i]);
    }
    return observedRate(observedRatio(amount, total));
  }

  // Anchor values are ratios against the default D1/D2 weights. Administrators'
  // own settings scale by those ratios, including a deliberately disabled metric.
  const launchEarlyWeights = [[3,16.5,14.5], [7,13,12], [14,9,8], [21,6,5]];
  function adjustLaunchWeights(specs, n, strength = 1) {
    if (!Number.isInteger(n) || n <= 3) return specs;
    const day = Math.min(n, 21);
    const right = launchEarlyWeights.findIndex(row => row[0] >= day);
    const start = launchEarlyWeights[right-1], end = launchEarlyWeights[right];
    const progress = (day-start[0]) / (end[0]-start[0]);
    const retain = i => (start[i] + (end[i]-start[i]) * progress) / launchEarlyWeights[0][i];
    const first = retain(1), second = retain(2);
    const factor = key => key === 'earlySmall' || key === 'earlyDirect' ? first :
      key === 'smallSlope' || key === 'directSlope' ? second : 1;
    const recipient = key => key === 'cumulativeConversion' || key === 'cumulativeDirectShare' ||
      key === 'dnSmallShape' || key === 'dnDirectShape' || (key === 'recentDailySlope' && strength >= 1);
    let released = 0, capacity = 0;
    for (const [,key,weight] of specs) {
      if (!(weight > 0)) continue;
      released += weight * (1 - factor(key));
      if (recipient(key)) capacity += weight;
    }
    if (!released || !capacity) return specs;
    return specs.map(([label,key,weight]) =>
      [label, key, weight * (recipient(key) ? 1 + released / capacity : factor(key))]);
  }

  function smallReferenceScore(item = {}, target = {}, current = {}, minimumEvidence = 3, weights = smallScoreWeights) {
    current = current || {};
    const parts = [];
    addVehicleEvidence(parts, target, item, weights);
    const add = (key, value, evidence) => parts.push({ key, value, evidence, weight:weights[key] ?? smallScoreWeights[key] });
    const itemTier = String(item.tier || '');
    const targetTier = String(target.tier || '');
    const sameBody = ['SUV', 'MPV', '轿车'].some(word => targetTier.includes(word) && itemTier.includes(word));
    add('tier', isKnownAttribute(targetTier) && isKnownAttribute(itemTier)
      ? (targetTier === itemTier ? 1 : sameBody ? 0.85 : 0.45) : NaN,
    `${targetTier || '未维护'} ↔ ${itemTier || '未维护'}`);
    add('energy', isKnownAttribute(target.energy) && isKnownAttribute(item.energy)
      ? (target.energy === item.energy ? 1 : 0.55) : NaN,
    `${target.energy || '未维护'} ↔ ${item.energy || '未维护'}`);
    add('node', isKnownAttribute(target.node) && isKnownAttribute(item.node)
      ? (target.node === item.node ? 1 : 0.62) : NaN,
    `${target.node || '未维护'} ↔ ${item.node || '未维护'}`);
    const targetDays = Number(target.smallDays);
    const itemDays = Number(item.days);
    add('days', targetDays > 0 && itemDays > 0
      ? Math.max(0, 1 - Math.abs(targetDays - itemDays) / Math.max(targetDays, 36)) : NaN,
    `${targetDays || 0}天 ↔ ${itemDays || 0}天`);
    const completed = current.completedOrders || [], n=completed.length;
    const referenceStart=item.small_start_date || item.dates?.[0];
    const datedReference=Number.isFinite(dateNumber(referenceStart));
    const closedD1=!current.asOf || (datedReference && referenceStart<current.asOf);
    const original=closedD1 ? smallReferenceDailyPrefix(item,Math.max(itemDays||0,n,1),current.asOf) : [];
    const alignedOrders=original.length===itemDays ? alignBlindDays(original,item,target,targetDays) : null;
    const reference=alignedOrders??original;
    const hourly = current.d1Hours;
    const quantities = [];
    if (n) {
      const d1=closedD1 ? (original[0] ?? observedQuantity(item.small_hourly_total)) : NaN;
      quantities.push(['d1','D1 全天',completed[0],d1]);
    }
    else if (hourly) {
      quantities.push(['d1','D1 发布后前'+hourly.elapsed+'小时',hourly.orders,closedD1?smallReferenceHourlyCount(item,original[0],hourly.elapsed):NaN]);
    }
    if (n>=2) {
      const sum=orders=>orders.reduce((total,value)=>total+observedQuantity(value),0);
      const equivalent=alignedSmallCumulative(reference,alignedOrders?targetDays:itemDays,targetDays,n,item.total_complete!==false);
      quantities.push(['size','D1–D'+n+' 累计',sum(completed),equivalent]);
      if (datedReference && typeof current.factor==='function' && Number.isFinite(dateNumber(target.smallStartDate))) {
        const factor=i=>current.factor(referenceStart,i);
        const slopeOrders=alignedOrders ? alignBlindDays(removeCalendarEffect(original,factor),item,target,targetDays) : original;
        const slope=smallDailySlopeEvidence({
          current:completed, reference:slopeOrders, currentDays:targetDays, referenceDays:alignedOrders?targetDays:itemDays,
          currentFactor:i=>current.factor(target.smallStartDate,i),
          referenceFactor:alignedOrders?()=>1:factor,
        });
        if (slope) add('slope',slope.value,slope.evidence);
      }
    }
    for (const [key,period,left,right] of quantities) {
      if (!Number.isFinite(left) || !Number.isFinite(right)) continue;
      const score=left===right?1:Math.min(left,right)/Math.max(left,right);
      const aligned=key==='size' && n>2 && itemDays!==targetDays ? `（${itemDays}→${targetDays}天折算）` : '';
      add(key,score,`${period} ${left}单 ↔ ${period} ${Math.round(right)}单${aligned}`);
    }
    const result=scoredEvidence(parts,minimumEvidence);
    result.eligible=result.eligible && quantities.every(([key])=>weights[key]===0 || result.parts.some(part=>part.key===key));
    return result;
  }

  const RELEASE_HOURS = Object.freeze({'上午':9,'下午':14,'晚上':19});
  function releaseStartHour(period, hours = [], field = 'orders', summaryHour = null) {
    if (Number.isInteger(summaryHour) && summaryHour >= 0 && summaryHour < 24) return summaryHour;
    const maintained = RELEASE_HOURS[String(period || '').trim()];
    if (Number.isInteger(maintained)) return maintained;
    const positive = hours.filter(row => Number.isInteger(row.hour) && row.hour >= 0 && row.hour < 24
      && Number.isFinite(row[field]) && row[field] > 0);
    return positive.length ? Math.min(...positive.map(row => row.hour)) : -1;
  }

  function releaseHourForTarget(target, stage, hours = []) {
    const small = stage === 'small', config = target.releaseDefaults || {};
    const period = small ? target.smallPeriod : target.period;
    const day = small ? target.smallStartDate : target.launchDate;
    const originalPeriod = (small ? config.small_period : config.launch_period) || '未维护';
    const originalDay = small ? config.small_start_date : config.launch_date;
    const saved = day === originalDay && period === originalPeriod
      ? config[stage + '_release_start_hour'] : null;
    // Only user changes or legacy summaries require recomputing the default.
    return releaseStartHour(period, hours, small ? 'orders' : 'gross', saved);
  }

  function smallHourlyStart(item = {}) {
    if (Number.isInteger(item.release_start_hour) && item.release_start_hour >= 0 && item.release_start_hour < 24) return item.release_start_hour;
    const maintained = releaseStartHour(item.launch_period);
    if (maintained >= 0) return maintained;
    const explicit = item.small_start_hour;
    if (Number.isInteger(explicit) && explicit >= 0 && explicit < 24) return explicit;
    return (item.small_hourly_curve || []).findIndex(value => Number.isFinite(value) && value > 0);
  }

  function smallReferenceAvailable(item={},task='progress') {
    if(task==='hourly')return smallHourlyStart(item)>=0&&smallHourlyCurve(item).some(Number.isFinite);
    if(task==='slope')return item.daily_actual!==false&&dailySlope(item.daily_orders||[]).some(Number.isFinite);
    return item.total_complete!==false&&Number(item.total)>0;
  }

  // Automatic candidates only. Manual selections remain available.
  function hourlyDistance(item, start) {
    const source=smallHourlyStart(item);
    return start>=0 && source>=0 ? Math.abs(source-start) : Infinity;
  }

  function smallHourlyCurve(item = {}, targetStart = smallHourlyStart(item)) {
    const start = smallHourlyStart(item), source = item.small_hourly_curve || [];
    if (start < 0 || targetStart < 0 || targetStart > 23) return [];
    const end = Math.min(23, start + 23 - targetStart), terminal = source[end];
    const prior = start > 0 ? (source[start-1] ?? 0) : 0;
    if (!(terminal > prior)) return [];
    return Array.from({length:24}, (_, hour) => {
      if (hour < targetStart) return null;
      const value = source[Math.min(start + hour - targetStart, 23)];
      return Number.isFinite(value) ? Math.min(Math.max((value-prior) / (terminal-prior), 0), 1) : null;
    });
  }

  const smallHourlyScoreWeights=Object.freeze({release_hour:.16,hour_slope:.435,hour_progress:.275,...vehicleWeights});

  function smallHourlyReferenceScore(item = {}, current = {}, minimumEvidence = 1, weights = smallHourlyScoreWeights) {
    const hours = (current.hours || []).filter(row => Number.isInteger(row.hour) && Number.isFinite(row.orders) && row.orders >= 0);
    const positive = hours.filter(row => row.orders > 0), inferred = positive.length ? Math.min(...positive.map(row => row.hour)) : -1;
    const start = Number.isInteger(current.startHour) && current.startHour >= 0 ? current.startHour : inferred;
    const refStart = smallHourlyStart(item), parts = [];
    if (start >= 0 && refStart >= 0) parts.push({key:'release_hour',value:Math.max(0,1-Math.abs(start-refStart)/12),weight:weights.release_hour,evidence:`${start}时 ↔ ${refStart}时`});
    const curve = smallHourlyCurve(item,start), last = hours.length ? Math.max(...hours.map(row=>row.hour)) : -1;
    const counts = Array(24).fill(0);hours.forEach(row=>counts[row.hour]+=row.orders);
    const observed = counts.slice(Math.max(0,start)).reduce((a,b)=>a+b,0), cut = curve[last];
    if (start>=0 && last>start && observed>0 && cut>0 && curve.slice(start,last+1).every(Number.isFinite)) {
      let actual=0,previous=0,slopeGap=0,cumulativeGap=0;
      for(let hour=start;hour<=last;hour++) {
        const value=curve[hour];
        actual+=counts[hour];slopeGap+=Math.abs(counts[hour]/observed-(value-previous)/cut);
        cumulativeGap+=Math.abs(actual/observed-value/cut);previous=value;
      }
      parts.push({key:'hour_slope',value:Math.max(0,1-slopeGap/2),weight:weights.hour_slope,evidence:`发布后${last-start+1}小时新增量归一化比较`});
      parts.push({key:'hour_progress',value:Math.max(0,1-cumulativeGap/(last-start+1)),weight:weights.hour_progress,evidence:`截至${last}时的各小时累计占比比较`});
    }
    // A vehicle match alone cannot replace missing hourly observations.
    if (parts.length && current.target) addVehicleEvidence(parts, current.target, item, weights);
    return scoredEvidence(parts,minimumEvidence);
  }

  function smallHourlyForecast({hours=[],references=[],startHour,cumulativeWeight=.5}={}) {
    const invalid=hours.some(row=>!Number.isInteger(row.hour)||row.hour<0||row.hour>23||!Number.isFinite(row.orders)||row.orders<0);
    if(invalid)return {error:'D1分时存在无效小时或数量',total:null};
    const counts=Array(24).fill(0);hours.forEach(row=>counts[row.hour]+=row.orders);
    const observed=counts.reduce((a,b)=>a+b,0),first=counts.findIndex(value=>value>0),start=Number.isInteger(startHour)&&startHour>=0&&startHour<24?startHour:first,last=hours.length?Math.max(...hours.map(row=>row.hour)):-1;
    if(start<0||observed<=0)return {error:'D1尚无正数订单，等待有效分时数据',total:null,observed};
    if(last<start)return {error:'已采集末小时早于维护的发布时段，暂不能估算D1剩余小时',total:null,observed};
    const refs=references.map(row=>({...row,curve:smallHourlyCurve(row.item,start)}))
      .filter(row=>row.weight>0&&row.curve[last]>0&&row.curve.slice(start).every(Number.isFinite));
    if(!refs.length)return {error:'所选参考车型缺少有效D1分时曲线',total:null};
    // A late-opening reference running out of hours cannot prove an early close.
    if(last<23 && refs.every(r=>smallHourlyStart(r.item)+last-start>=23))
      return {error:'参考车型分时已到当日末小时，缺少可比的剩余时段',total:null,observed};
    const weight=refs.reduce((sum,row)=>sum+row.weight,0),curve=Array.from({length:24},(_,hour)=>hour<start?null:refs.reduce((sum,row)=>sum+row.curve[hour]*row.weight,0)/weight);
    const cut=curve[last],recentStart=Math.max(start,last-2),prior=recentStart>start?curve[recentStart-1]:0;
    const recent=counts.slice(recentStart,last+1).reduce((a,b)=>a+b,0),recentShare=cut-prior;
    // Release-period demand excludes earlier orders, which remain in observed.
    // With less than one expected order the recent-rate fit is unstable.
    const cumulativeScale=counts.slice(start).reduce((a,b)=>a+b,0)/cut;
    const expected=recentShare*cumulativeScale;
    const support=Math.min(1,Math.max(0,(expected-1)/Math.max(1,last-recentStart)));
    const recentWeight=(1-cumulativeWeight)*support;
    const scale=recentWeight>0?cumulativeScale*(1-recentWeight)+recent/recentShare*recentWeight:cumulativeScale;
    const remaining=Math.max(0,Math.round(scale*(1-cut))),future=distributeInteger(remaining,curve.slice(last+1).map((value,i)=>Math.max(value-curve[last+i],0)));
    const total=observed+remaining,actual=Array(24).fill(null),forecast=Array(24).fill(null),predictedHours=Array(24).fill(null);let running=counts.slice(0,start).reduce((sum,value)=>sum+value,0);
    for(let hour=start;hour<=last;hour++){running+=counts[hour];actual[hour]=running/total;}
    if(last<23){forecast[last]=running/total;future.forEach((value,index)=>{const hour=last+index+1;predictedHours[hour]=value;running+=value;forecast[hour]=running/total;});}
    return {error:'',observed,total,remaining,start,last,actual,forecast,predictedHours,curve};
  }


  // Preserve launch and closing impulses; resample only the cumulative middle.
  function stretchCompletion(curve, length) {
    const n=curve.length, m=Math.round(length);
    if(!n||m<1||!curve.every((v,i)=>Number.isFinite(v)&&v>=0&&(!i||v>=curve[i-1]))||!(curve[n-1]>0))return [];
    const normalized=curve.map(v=>v/curve[n-1]);
    if(n===m)return normalized;
    if(n<5||m<5)return [];
    const at=x=>{const lo=Math.floor(x),fraction=x-lo;return normalized[lo]+fraction*(normalized[Math.min(lo+1,n-1)]-normalized[lo]);};
    return Array.from({length:m},(_,i)=>i<2?normalized[i]:i>=m-2?normalized[n-m+i]:at(1+(i-1)*(n-4)/(m-4)));
  }

  // A known terminal total does not make a partial daily history complete.
  // Do not replace missing actual days with a standardized curve or stretch a prefix.
  // Align the two independent periods at configuration disclosure. Preserve each
  // period's volume and keep its opening impulse on its first calendar day.
  function alignBlindDays(orders, item, target, days) {
    const source=item.schedule, dest=target?.schedule;
    if (!source?.blind_start || !dest?.blind_start || !source.reveal || !dest.reveal) return null;
    const split=(info,start)=>(dateNumber(info.reveal)-dateNumber(start))/86400000;
    const from=split(source,item.small_start_date), to=split(dest,target.smallStartDate);
    if (!(from>0 && from<orders.length && to>0 && to<days) ||
        !Number.isInteger(from)||!Number.isInteger(to)||!Number.isInteger(days)||days>366||
        !orders.every(v=>Number.isFinite(v)&&v>=0))return [];
    const sum=values=>values.reduce((s,x)=>s+x,0);
    function fit(values,n){
      if(values.length===n)return values;
      const volume=sum(values);
      if(n===1)return [volume];
      const curve=Array.from({length:n},(_,i)=>{
        const x=i*(values.length-1)/(n-1), left=Math.floor(x);
        return values[left]+((values[left+1]??values[left])-values[left])*(x-left);
      });
      const mass=sum(curve);
      return curve.map(v=>mass?v*volume/mass:volume/n);
    }
    return [...fit(orders.slice(0,from),to),...fit(orders.slice(from),days-to)];
  }

  function adaptSmallDailyOrders(item = {}, targetDays, factor = () => 1, target = null) {
    if (item.total_complete === false || item.daily_actual === false) return [];
    const orders = item.daily_orders || [];
    let curve;
    if (orders.length) {
      const days = Number(item.days || orders.length);
      if (orders.length !== days) return [];
      const values = orders.map(observedQuantity);
      if (!values.every(Number.isFinite)) return [];
      let total = 0;
      curve = values.map(value => (total += value));
    } else {
      const progress = item.small_progress || [];
      if (progress.length !== Number(item.days || progress.length)) return [];
      curve = progress.map(observedQuantity);
    }
    // Remove calendar effects on the source's dates, before changing its length.
    const ordersWithoutCalendar = removeCalendarEffect(curve.map((value, index) =>
      value - (index ? curve[index - 1] : 0)), factor);
    let total = 0;
    const segmented = alignBlindDays(ordersWithoutCalendar,item,target,targetDays);
    if(segmented){
      const volume=segmented.reduce((sum,v)=>sum+v,0);
      return volume>0?segmented.map(v=>v/volume):[];
    }
    const adapted = stretchCompletion(ordersWithoutCalendar.map(value => (total += value)), targetDays);
    return adapted.map((value, index) => value - (index ? adapted[index - 1] : 0));
  }

  function launchDailyReference(item = {}, today) {
    const parse = value => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return NaN;
      const time = Date.parse(value + 'T00:00:00Z');
      return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : NaN;
    };
    const days = Number(item.days), start = parse(item.launch_date), end = parse(item.end_date), now = parse(today);
    const source = item.daily_orders || [], observed = [];
    const completed = Number.isInteger(days) && days > 0 && Number.isFinite(start) && Number.isFinite(now)
      ? Math.max(0, Math.min(days, Math.floor((now - start) / 86400000))) : 0;
    for (let i = 0; i < Math.min(completed, source.length); i++) {
      const value = weightedObserved([{value:source[i], weight:1}]);
      if (!Number.isFinite(value) || value < 0) break;
      observed.push(value);
    }
    const fail = reason => ({available:false, reason, orders:[], observed});
    if (!Number.isInteger(days) || days < 1 || ![start, end, now].every(Number.isFinite))
      return fail('首销完整时间窗口未维护');
    if (end - start !== (days - 1) * 86400000) return fail('首销日期与天数不一致');
    if (end >= now) return fail('首销期尚未结束');
    if (observed.length !== days) return fail('首销逐日大定未收齐或存在无效数量');
    if (!(observed[0] > 0)) return fail('D1大定不大于0，无法构建相对D1基础曲线');
    return {available:true, reason:'', orders:observed, observed};
  }

  function removeCalendarEffect(orders, factor) {
    const values = orders.map((value, index) => {
      const multiplier = observedQuantity(factor(index));
      return multiplier > 0 ? observedQuantity(value) / multiplier : NaN;
    });
    return values.every(Number.isFinite) ? values : [];
  }

  function adaptLaunchDailyOrders(item, targetDays, today, factor = () => 1) {
    const reference = launchDailyReference(item, today);
    if (!reference.available) return [];
    let total = 0;
    const curve = removeCalendarEffect(reference.orders, factor).map(value => (total += value));
    const adapted = stretchCompletion(curve, targetDays);
    return adapted.map((value, index) => Math.max((value - (index ? adapted[index-1] : 0)) * total, 0));
  }

  // Source mix is separate from gross allocation. Only complete reference days are stretched.
  function launchComponentShape(references, field, targetDays, today, factor=()=>1) {
    const usable=[];
    for (const {item,weight} of references) {
      if (!item || !(weight>0)) continue;
      const status=launchDailyReference(item,today);
      if (!status.available) continue;
      const small=(item.daily_small||[]).slice(0,item.days).map(observedQuantity);
      const direct=(item.daily_direct||[]).slice(0,item.days).map(observedQuantity);
      if (small.length!==Number(item.days) || direct.length!==Number(item.days) || !small.every((v,i)=>
        Number.isFinite(v)&&Number.isFinite(direct[i])&&Math.abs(v+direct[i]-status.orders[i])<1e-6)) continue;
      const natural=removeCalendarEffect(field==='daily_small'?small:direct,i=>factor(item,i));
      let total=0;
      const cumulative=natural.map(v=>(total+=v));
      if (!(total>0)) continue;
      const curve=stretchCompletion(cumulative,targetDays);
      if (!curve.length) continue;
      usable.push({weight,shape:curve.map((v,i)=>Math.max(v-(i?curve[i-1]:0),0))});
    }
    const total=usable.reduce((s,r)=>s+r.weight,0);
    return total?Array.from({length:targetDays},(_,i)=>usable.reduce((s,r)=>s+r.weight*r.shape[i],0)/total):[];
  }

  function splitLaunchSources({gross,baselineDirect,smallShape,directShape,smallTotal,directTotal,mobility}) {
    const unchanged=warning=>({direct:[...baselineDirect],warnings:warning?[warning]:[]});
    const n=gross.length;
    if (!n || !smallTotal || !directTotal) return unchanged('');
    if (smallShape.length!==n || directShape.length!==n ||
        !smallShape.every(v=>Number.isFinite(v)&&v>=0) || !directShape.every(v=>Number.isFinite(v)&&v>=0))
      return unchanged('订单来源分项曲线不足，保留原逐日拆分；占比可能保持不变');
    if (mobility.length!==n || !mobility.every(v=>Number.isFinite(v)&&v>=0) ||
        !gross.every((v,i)=>Number.isInteger(v)&&v>=0&&Number.isInteger(baselineDirect[i])&&baselineDirect[i]>=0&&baselineDirect[i]<=v))
      return unchanged('订单来源拆分约束无效，保留原逐日拆分');
    const active=gross.map((v,i)=>v>0&&mobility[i]>0?i:-1).filter(i=>i>=0);
    if (!active.length) return unchanged('');
    const target=active.reduce((s,i)=>s+baselineDirect[i],0),capacity=active.reduce((s,i)=>s+gross[i],0);
    if (!target || target===capacity) return unchanged('');
    const logit=p=>Math.log(Math.max(1e-9,Math.min(1-1e-9,p))/(1-Math.max(1e-9,Math.min(1-1e-9,p))));
    const desired=gross.map((v,i)=>{
      const s=smallTotal*smallShape[i],d=directTotal*directShape[i],base=v?baselineDirect[i]/v:0;
      const share=s+d>0?d/(s+d):base,blend=Math.min(mobility[i],1);
      return logit(base+(share-base)*blend);
    });
    // Calibrate under daily capacities, retaining both terminals and zero-weight bridge days.
    const maxWeight=Math.max(...active.map(i=>mobility[i]));
    const value=(i,shift)=>gross[i]/(1+Math.exp(-desired[i]-shift*mobility[i]/maxWeight));
    let low=-1,high=1;
    const sum=shift=>active.reduce((s,i)=>s+value(i,shift),0);
    for(let k=0;k<80&&sum(low)>target;k++)low*=2;
    for(let k=0;k<80&&sum(high)<target;k++)high*=2;
    for(let k=0;k<100;k++){const mid=(low+high)/2;if(sum(mid)<target)low=mid;else high=mid;}
    const direct=[...baselineDirect],quotas=active.map(i=>({i,value:value(i,(low+high)/2)}));
    quotas.forEach(({i,value})=>direct[i]=Math.min(gross[i],Math.floor(value)));
    let remainder=target-active.reduce((s,i)=>s+direct[i],0);
    for(const {i} of quotas.sort((a,b)=>(b.value-Math.floor(b.value))-(a.value-Math.floor(a.value))||a.i-b.i))
      if(remainder>0&&direct[i]<gross[i]){direct[i]++;remainder--;}
    if(remainder) return unchanged('订单来源整数分配未收敛，保留原逐日拆分');
    return {direct,warnings:[]};
  }

  function normalizedShapeSimilarity(current, reference) {
    if(current.length<3||reference.length<3)return NaN;
    if(!current.every(v=>Number.isFinite(v)&&v>=0)||!reference.every(v=>Number.isFinite(v)&&v>=0))return NaN;
    const mass=(values,n)=>{let sum=0;const c=[0,...values.map(v=>(sum+=v))];if(!sum)return [];
      const at=x=>{const i=Math.floor(x);return (c[i]+(x-i)*((c[i+1]??c[i])-c[i]))/sum;};
      return Array.from({length:n},(_,i)=>at((i+1)*values.length/n)-at(i*values.length/n));};
    const a=mass(current,Math.max(current.length,reference.length)),b=mass(reference,a.length);
    return a.length&&b.length?Math.max(0,1-a.reduce((sum,v,i)=>sum+Math.abs(v-b[i]),0)/2):NaN;
  }

  function launchHourlyItem(item={}) {
    return {small_hourly_curve:item.hourly_curve||[],small_start_hour:item.launch_start_hour,launch_period:item.launch_period,release_start_hour:item.release_start_hour};
  }

  // Release age uses complete seven-day bins, not each model's latest weeks.
  // Missing or unfinished days invalidate that bin; zero remains a real value.
  function releaseWeeks({rows=[],launchDate,today,since='',factor=()=>1}={}) {
    const start=Date.parse(`${launchDate}T00:00:00Z`),now=Date.parse(`${today}T00:00:00Z`);
    if(!Number.isFinite(start)||!Number.isFinite(now)||now<=start)return [];
    const days=new Map();
    for(const row of rows)days.set(row.date,days.has(row.date)?null:row);
    const weeks=[];
    const firstWeek=since?Math.max(0,Math.ceil((Date.parse(since+'T00:00:00Z')-start)/604800000)):0;
    for(let index=firstWeek;index<Math.floor((now-start)/604800000);index++){
      const dates=Array.from({length:7},(_,i)=>new Date(start+(index*7+i)*86400000).toISOString().slice(0,10));
      const values=dates.map(day=>days.get(day)),factors=dates.map(day=>Number(factor(day)));
      if(!values.every(row=>row&&row.complete!==false&&Number.isFinite(observedQuantity(row.lock)))||!factors.every(v=>Number.isFinite(v)&&v>0))continue;
      const sum=field=>values.every(row=>Number.isFinite(observedQuantity(row[field])))?values.reduce((n,row)=>n+observedQuantity(row[field]),0):null;
      const denominator=factors.reduce((a,b)=>a+b,0),lock=sum('lock'),gross=sum('gross');
      weeks.push({week:index+1,start_date:dates[0],end_date:dates[6],lock,gross,level:lock/denominator,gross_level:gross===null?null:gross/denominator});
    }
    return weeks;
  }

  function alignedReleaseCurves(current=[],reference=[]) {
    const lookup=new Map(reference.map(row=>[row.week,row.level]));
    const pairs=current.filter(row=>Number.isFinite(row.level)&&Number.isFinite(lookup.get(row.week)));
    return {weeks:pairs.map(row=>row.week),current:pairs.map(row=>row.level),reference:pairs.map(row=>lookup.get(row.week))};
  }

  const steadyScoreWeights = Object.freeze({tier:.04,energy:.04,node:.04,launch_shape:.515,steady_shape:.235,...vehicleWeights});

  function steadyReferenceStart(today) {
    const date = new Date(today+'T00:00:00Z');
    const lastDay = new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()-2,0)).getUTCDate();
    return new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()-3,Math.min(date.getUTCDate(),lastDay))).toISOString().slice(0,10);
  }

  // Keep bridge allocations within each week, with rising daily intensity across
  // a month's forecast weeks. Normalize partial weeks by their covered days.
  function steadyMonthlyAllocation(dates, planned) {
    const months = new Map(), result = [...planned];
    dates.forEach((date,index)=>{
      const month = date.slice(0,7);
      if (!months.has(month)) months.set(month,new Map());
      const weeks = months.get(month);
      const monday = Math.floor((dateNumber(date)/86400000+3)/7);
      if (!weeks.has(monday)) weeks.set(monday,[]);
      weeks.get(monday).push(index);
    });
    for (const weeks of months.values()) {
      if (weeks.size < 2) continue;
      const groups = [...weeks.values()];
      const totals = groups.map(group=>group.reduce((n,i)=>n+planned[i],0));
      const total = totals.reduce((a,b)=>a+b,0);
      if (!total) continue;
      const monthlyMean = total/groups.reduce((n,group)=>n+group.length,0);
      let previous = 0;
      const weights = groups.map((group,i)=>{
        const level = Math.max(totals[i]/group.length,i?previous+monthlyMean*.05:0);
        previous = level;
        return level*group.length;
      });
      const weekVolumes = distributeInteger(total,weights);
      groups.forEach((group,w)=>{
        const daily = distributeInteger(weekVolumes[w],group.map(i=>planned[i]));
        group.forEach((index,i)=>{result[index]=daily[i];});
      });
    }
    return result;
  }

  function steadyReferenceScore(item = {}, target = {}, current = {}, minimumEvidence = 3, weights = steadyScoreWeights) {
    const parts = [];
    addVehicleEvidence(parts, target, item, weights);
    const add = (key, value, evidence) => parts.push({ key, value, evidence });
    add('tier', isKnownAttribute(target.tier) && isKnownAttribute(item.tier)
      ? (target.tier === item.tier ? 1 : 0.5) : NaN,
    `${target.tier || '未维护'} ↔ ${item.tier || '未维护'}`);
    add('energy', energySimilarity(target.energy,item.energy),
    `${target.energy || '未维护'} ↔ ${item.energy || '未维护'}`);
    add('node', isKnownAttribute(target.node) && isKnownAttribute(item.node)
      ? (target.node === item.node ? 1 : 0.62) : NaN,
    `${target.node || '未维护'} ↔ ${item.node || '未维护'}`);
    const source=(item.direct_curve||[]).map(observedQuantity),horizon=current.launch_days||source.length;
    const adapted=source.length&&source.every(Number.isFinite)&&(!item.launch_days||source.length===Number(item.launch_days))?stretchCompletion(source.reduce((out,v)=>{out.push((out.at(-1)||0)+v);return out;},[]),horizon):[];
    const reference=adapted.map((v,i)=>v-(i?adapted[i-1]:0)).slice(0,(current.direct_curve||[]).length);
    add('launch_shape',normalizedShapeSimilarity(current.direct_curve||[],reference),'全首销已观测段直接大定归一化形状；不比较绝对量');
    const aligned=alignedReleaseCurves(current.release_weeks||[],item.release_weeks||[]);
    add('steady_shape',normalizedShapeSimilarity(aligned.current,aligned.reference),'发布后同龄完整周的日历还原趋势；缺失周不补0');
    const result=scoredEvidence(parts.map(part=>({...part,weight:weights[part.key]})),minimumEvidence);
    result.eligible=result.eligible&&result.parts.some(part=>part.key==='launch_shape'||part.key==='steady_shape');
    return result;
  }

  function completedSmallOrderDays(start, end, today, primary = [], fallback = []) {
    const parse = value => Date.parse(`${value}T00:00:00Z`);
    const first = parse(start), last = parse(end), now = parse(today);
    if (![first, last, now].every(Number.isFinite) || last < first)
      return {rows: [], missing: [], missingDates: [], expected: 0, error: '小订时间窗口缺失或冲突'};
    const expected = Math.max(0, Math.min(Math.round((now-first)/86400000), Math.round((last-first)/86400000)+1));
    const index = source => {
      const result = new Map();
      source.forEach(row => result.set(row.date, result.has(row.date) ? null : row.orders));
      return result;
    };
    // Keep Dn labels for existing callers; diagnostics compare absolute dates.
    const sources = [index(primary), index(fallback)], rows = [], missing = [], missingDates = [];
    for (let day = 0; day < expected; day += 1) {
      const date = new Date(first + day*86400000).toISOString().slice(0,10);
      const value = sources.map(source => source.get(date)).find(value =>
        value !== null && value !== undefined && String(value).trim() !== '' && Number.isFinite(Number(value)) && Number(value) >= 0);
      if (value === undefined) {missing.push(`D${day+1}`);missingDates.push(date);}
      else rows.push({label:`D${day+1}`, date, orders:Number(value), actual:true});
    }
    return {rows, missing, missingDates, expected, error:''};
  }

  function smallExtensionRows({start, originalEnd, end, today, originalRows, daily, fallback, todayFloor=0, reveal}) {
    const days=(dateNumber(end)-dateNumber(originalEnd))/86400000;
    const originalDays=(dateNumber(originalEnd)-dateNumber(start))/86400000+1;
    if (!Number.isInteger(days) || days<0 || !Number.isInteger(originalDays) || originalDays<1 || originalDays+days>366)
      return {error:'延期截止须在原小订结束日及之后，且总窗口最多366天'};
    if (!days) return {rows:[],minimum:null};
    const startExtension=shiftCalendarDate(originalEnd,2);
    const checked=completedSmallOrderDays(startExtension,end,today,daily,fallback);
    if (checked.error || checked.missingDates.length)
      return {error:checked.error || '延期逐日小订缺失：'+checked.missingDates.join('、')};
    const normal=reveal?originalRows.filter(row=>row.date>=reveal):originalRows;
    const completed=normal.filter(row=>row.actual);
    const minimum=Math.min(...(completed.length?completed:normal).map(row=>row.orders));
    if (!Number.isFinite(minimum) || minimum<0)
      return {error:'原小订窗口缺少可用日量，无法计算延期日量'};
    const rows=Array.from({length:days},(_,i)=>{
      const date=shiftCalendarDate(originalEnd,i+2),actual=i<checked.rows.length;
      const orders=actual?checked.rows[i].orders:date===today?Math.max(minimum,todayFloor):minimum;
      return {date,label:'D'+(originalDays+i+1),orders,actual};
    });
    return {rows,minimum};
  }

  function launchExtensionRows({start, originalEnd, end, today, originalRows, observations, hasSmall, share, lockRate}) {
    const days=(dateNumber(end)-dateNumber(originalEnd))/86400000;
    const originalDays=(dateNumber(originalEnd)-dateNumber(start))/86400000+1;
    if (!end) return {rows:[],error:''};
    if (!Number.isInteger(days) || days<0 || !Number.isInteger(originalDays) || originalDays<1 || originalDays+days>366)
      return {rows:[],error:'首销延期截止须在原结束日及之后，且总窗口最多366天'};
    if (!days) return {rows:[],error:''};

    const original=originalRows.filter(row=>Number.isFinite(observedQuantity(row.gross)));
    const closed=original.filter(row=>row.actual && row.date<today);
    const minimum=Math.min(...(closed.length?closed:original.filter(row=>!row.actual)).map(row=>Number(row.gross)));
    const byDate=new Map(observations.map(row=>[row.date,row]));
    const rows=[], missing=[];
    let error='', actualLock=0, forecastGross=0, lockFloorAdjustment=0;
    for (let i=0;i<days;i++) {
      const index=originalDays+i, date=shiftCalendarDate(originalEnd,i+2), actual=date<today;
      const entry=date<=today?byDate.get(date):null;
      const observedSmall=observedQuantity(entry?.small_to_big);
      let gross=observedQuantity(entry?.gross), small=observedSmall, direct=observedQuantity(entry?.direct);
      const lock=observedQuantity(entry?.lock);
      if (actual) {
        if (!Number.isFinite(gross)) missing.push(date);
        if (!hasSmall) {small=0;direct=gross;}
        actualLock+=lock;
      } else {
        if (!Number.isFinite(minimum)) error='原首销窗口缺少可用日量，无法计算延期日量';
        const smallFloor=hasSmall && Number.isFinite(small)?small:0;
        const directFloor=Number.isFinite(direct)?direct:0;
        gross=Math.max(minimum,Number.isFinite(gross)?gross:0,smallFloor+directFloor);
        if (!hasSmall || gross===0) {small=0;direct=gross;}
        else if (Number.isFinite(share)) {
          direct=Math.max(directFloor,Math.min(Math.round(gross*share),gross-smallFloor));
          small=gross-direct;
        } else {small=NaN;direct=NaN;}
        forecastGross+=gross;
        if (Number.isFinite(lock)) lockFloorAdjustment=Math.max(0,lock-Math.round(gross*lockRate));
      }
      rows.push({day:'D'+(index+1),index,date,actual,extension:true,current_estimate:date===today,
        day_type_label:actual?'延期实绩':'延期估算',day_type_short:actual?'真实':'延期',
        gross:Number.isFinite(gross)?gross:null,small_to_big:Number.isFinite(small)?small:null,
        direct:Number.isFinite(direct)?direct:null,observedSmall:date===today&&Number.isFinite(observedSmall)?observedSmall:0,
        lock:actual&&Number.isFinite(lock)?lock:null});
    }
    if (missing.length) error='延期已结束日缺少真实大定：'+missing.join('、');
    const lock=actualLock+(forecastGross===0?0:Math.round(forecastGross*lockRate)+lockFloorAdjustment);
    return {rows,error,lock,hasSmall,minimum:Number.isFinite(minimum)?minimum:null};
  }

  function extendLaunchScenario(scenario,extension,smallTotal) {
    if (extension.error) return {...scenario,available:false,bridgeError:extension.error,rows:[]};
    if (!extension.rows.length) return scenario;
    let gross=scenario.gross, small=scenario.small, direct=scenario.direct;
    const tail=extension.rows.map(input=>{
      const row={...input};
      if (!row.actual && extension.hasSmall) {
        const remaining=Number.isFinite(smallTotal)&&smallTotal>0&&Number.isFinite(small)
          ? Math.max(0,smallTotal-small) : NaN;
        if (Number.isFinite(remaining) && (remaining===0 || Number.isFinite(row.small_to_big))) {
          row.small_to_big=Math.max(row.observedSmall,Math.min(row.small_to_big??0,remaining));
          row.direct=row.gross-row.small_to_big;
        } else if (row.gross===0) {row.small_to_big=0;row.direct=0;}
        else {row.small_to_big=null;row.direct=null;}
      }
      gross+=observedQuantity(row.gross);small+=observedQuantity(row.small_to_big);direct+=observedQuantity(row.direct);
      return {...row,daily_gross:row.gross,cumulative_gross:gross,cumulative_small:small,cumulative_direct:direct,
        small_conversion:observedRatio(small,smallTotal),direct_share:observedRatio(direct,gross)};
    });
    const rows=[...scenario.rows,...tail].map(row=>({...row,small_completion:observedRatio(row.cumulative_small,small),
      direct_completion:observedRatio(row.cumulative_direct,direct)}));
    return {...scenario,rows,gross,small,direct,lock:scenario.lock+extension.lock,conversion:observedRatio(small,smallTotal),
      share:observedRatio(direct,gross),extensionDays:tail.length,extensionMinimum:extension.minimum};
  }

  // Bounded transition: protect the first future day, half participation on day 2.
  function defaultBridgeWeights(count) {
    return Array.from({length: Math.max(0, Math.floor(Number(count) || 0))}, (_, index) => index === 0 ? 0 : index === 1 ? .5 : 1);
  }

  function bridgeWeightTokens(text) {
    const input = String(text ?? '').trim();
    return input ? input.split(/\s*[,，]\s*|\s+/) : [];
  }

  function resolveBridgeWeights(text, count) {
    const weights = defaultBridgeWeights(count);
    if (!weights.length) return {weights, error:''};
    const tokens = bridgeWeightTokens(text);
    const overrides = tokens.map(Number);
    if (tokens.some(token => !token) || overrides.some(value => !Number.isFinite(value) || value < 0)) {
      return {weights:[], error:'差额权重需填写非负数，多个值用逗号分隔'};
    }
    if (overrides.length > weights.length) {
      return {weights:[], error:`当前只有${weights.length}个待预测日，请减少差额权重个数`};
    }
    overrides.forEach((value, index) => { weights[index] = value; });
    return {weights, error:''};
  }

  // Display only: adjacent-day change, with gaps and zero denominators left unknown.
  function dailySlope(values) {
    return values.map((value, index) => index > 0 && Number.isFinite(value) && value >= 0 && Number.isFinite(values[index - 1]) && values[index - 1] > 0 ? value / values[index - 1] - 1 : NaN);
  }

  // Evidence is indexed by calendar day, not by the count of available rows.
  // Unknown days break cumulative progress and adjacent-day slopes, not the axis.
  function smallDailyEvidence({rows = [], startDate, days, total, factor = () => 1}) {
    const start = dateNumber(startDate), count = positiveDays(days), byDate = new Map();
    for (const row of rows) byDate.set(row.date, byDate.has(row.date) ? null : row);
    const aligned = Array.from({length:count}, (_,index) => Number.isFinite(start)
      ? byDate.get(new Date(start+index*86400000).toISOString().slice(0,10)) || null : null);
    const normalized = aligned.map((row,index) => {
      const quantity = observedQuantity(row?.orders), multiplier = observedQuantity(factor(index,row?.date));
      return multiplier > 0 ? quantity/multiplier : NaN;
    });
    const anchor = normalized[0], daily = normalized.map(value => anchor > 0 ? value/anchor : NaN);
    let running = 0;
    const cumulative = aligned.map(row => {
      running += observedQuantity(row?.orders);
      return Number.isFinite(total) && total > 0 ? running/total : NaN;
    });
    const firstForecast = aligned.findIndex(row => row?.actual === false && Number.isFinite(observedQuantity(row.orders)));
    const anchorIndex = firstForecast > 0 && aligned[firstForecast-1]?.actual === true ? firstForecast-1 : -1;
    return {rows:aligned, daily, cumulative, slope:dailySlope(normalized), anchorIndex};
  }

  function anchoredAllocate({remaining, anchor=null, anchorFactor=1, anchorShape=1, shapes=[], factors=[], weights=[]}) {
    const total = Math.round(Number(remaining));
    const n = shapes.length, warnings = [];
    const fail = error => ({values:[], base:[], weights:[], warnings, error});
    if (!Number.isSafeInteger(total) || total < 0) return fail('剩余量无效或超出可计算范围');
    if (!n) return total ? fail('没有剩余日期承接剩余量') : {values:[],base:[],weights:[],warnings,error:''};
    if (!shapes.every(v=>Number.isFinite(v)&&v>=0)) return fail('到天基础曲线缺失或无效，请检查所选参考车型的完整逐日数据');
    if (factors.length!==n || weights.length!==n || !factors.every(v=>Number.isFinite(v)&&v>0) || !weights.every(v=>Number.isFinite(v)&&v>=0)) return fail('日历系数必须为正数，差额权重必须为非负数且覆盖全部待预测日期');
    const anchored = anchor!==null && Number.isFinite(anchor) && anchor>=0 && anchorFactor>0 && anchorShape>0;
    const shape = shapes.map((value,i)=>value*factors[i]);
    const shapeSum = shape.reduce((a,b)=>a+b,0);
    // A verified zero remainder needs no positive mass in the future tail.
    // Missing/invalid shapes and calendar controls were still checked above.
    if (!shapeSum && total === 0) return {values:Array(n).fill(0),base:Array(n).fill(0),weights:Array(n).fill(0),warnings,error:'',difference:0};
    if (!shapeSum) return fail('参考自然日曲线没有有效量');
    const base = anchored ? shape.map(value=>anchor/anchorFactor*value/anchorShape) : shape.map(value=>total*value/shapeSum);
    if (!anchored) warnings.push('无前一天完整真实值，按日历调整后的参考曲线分配');
    const difference = total-base.reduce((a,b)=>a+b,0);
    const rawWeights = weights.map((weight,i)=>weight*(base[i]>0?base[i]:factors[i]));
    let effective = [...rawWeights], values=[...base];
    if (n===1) {
      if (Math.abs(difference)>.5) warnings.push('仅剩一天，无法渐进分配，末日承接全部剩余量');
      return {values:[total],base,weights:[1],warnings,error:'',difference};
    }
    if (Math.abs(difference)>1e-8 && !effective.some(v=>v>0)) return fail('差额非零但全部调整权重为0，请至少启用一个待预测日期');
    if (difference>=0) {
      const sum=effective.reduce((a,b)=>a+b,0);
      values=base.map((value,i)=>value+(sum?difference*effective[i]/sum:0));
    } else {
      let deficit=-difference;
      for(let round=0;round<=n && deficit>1e-8;round++) {
        let active=values.map((value,i)=>value>1e-8&&effective[i]>0?i:-1).filter(i=>i>=0);
        if(!active.length) {
          active=values.map((value,i)=>value>1e-8?i:-1).filter(i=>i>=0);
          if(!active.length)break;
          warnings.push('剩余量不足以保留衔接基准，已放开零权重日期；请复核终局');
          active.forEach(i=>effective[i]=values[i]);
        }
        const sum=active.reduce((s,i)=>s+effective[i],0),before=deficit;
        active.forEach(i=>{const take=Math.min(values[i],before*effective[i]/sum);values[i]-=take;deficit-=take});
      }
    }
    if(Math.abs(difference)>Math.max(base.reduce((a,b)=>a+b,0)*.3,1))warnings.push('终局剩余量与前日衔接曲线差异超过30%，请复核');
    const sum=effective.reduce((a,b)=>a+b,0);
    return {values:distributeInteger(total,values),base,weights:effective.map(value=>sum?value/sum:0),warnings,error:'',difference};
  }

  // Shared lifecycle baseline helpers live after the stage calculations.
  function recentSteadyBaseline({rows=[],startDate,today,factor=()=>1}) {
    const byDate=new Map();
    for(const row of rows)byDate.set(row.date,byDate.has(row.date)?null:row.lock);
    const values=[];
    for(let i=1;i<=14;i++) {
      const date=new Date(Date.parse(today+'T00:00:00Z')-i*86400000).toISOString().slice(0,10);
      if(date<startDate)break;
      const value=byDate.get(date),weight=factor(date);
      if(typeof value!=='number'||!Number.isFinite(value)||value<0||!Number.isFinite(weight)||weight<=0)break;
      values.unshift(value/weight);
    }
    if(!values.length)return {available:false,level:null,ratio:null};
    const mean=items=>items.reduce((a,b)=>a+b,0)/items.length,level=mean(values.slice(-7)),previous=values.length===14?mean(values.slice(0,7)):null;
    return {available:true,level,ratio:previous>0?level/previous:1,days:values.length,flatTrend:!(previous>0)};
  }

  // Keep absolute calendar positions: a missing/duplicate date is unknown,
  // never a reason to shift a later order into an earlier Dn or calendar factor.
  function launchDirectObservations({rows = [], launchDate, endDate, days, today, factor = () => 1}) {
    const stage = launchStage({launchDate,endDate,days},today);
    const count = stage.key === 'ended' ? stage.days : stage.key === 'active' ? stage.day-1 : 0;
    const byDate = new Map();
    for (const row of rows) byDate.set(row.date,byDate.has(row.date)?null:row);
    const first = dateNumber(launchDate);
    return Array.from({length:count}, (_,index) => {
      const day = new Date(first+index*86400000).toISOString().slice(0,10);
      const value = observedQuantity(byDate.get(day)?.direct), multiplier = factor(day,index);
      return Number.isFinite(multiplier) && multiplier > 0 ? value/multiplier : NaN;
    });
  }

  function launchDirectBaseline({rows = [], launchDate, endDate, today, factor = () => 1}) {
    const unavailable = reason => ({available:false, level:null, ratio:null, reason});
    const valid = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
    if (!launchDate || !endDate || !today) return unavailable('首销日期缺失');
    if (today <= launchDate) return unavailable('尚无已结束首销日');
    const last = new Date(Math.min(Date.parse(endDate+'T00:00:00Z'), Date.parse(today+'T00:00:00Z')-86400000));
    if (!Number.isFinite(last.getTime())) return unavailable('首销日期无效');
    const count = Math.floor((last-Date.parse(launchDate+'T00:00:00Z'))/86400000)+1;
    if (count <= 0) return unavailable('首销日期范围无效');
    const byDate = new Map();
    for (const row of rows) byDate.set(row.date, byDate.has(row.date)?null:row);
    const sample = [];
    for (let i=count-1;i>=0;i--) {
      const date = new Date(last.getTime()-i*86400000).toISOString().slice(0,10), row=byDate.get(date);
      if (!row || !valid(row.direct) || (valid(row.gross) && row.direct>row.gross)) return unavailable(`${date}首销直接大定缺失或异常`);
      const calendarFactor=factor(date);
      if (!Number.isFinite(calendarFactor) || calendarFactor<=0) return unavailable('日历系数无效');
      sample.push({date,direct:row.direct,factor:calendarFactor});
    }
    const values=sample.map(row=>row.direct/row.factor);
    const average=items=>items.reduce((sum,value)=>sum+value,0)/items.length;
    const level=average(values),xMean=(values.length-1)/2,y=values.map(v=>Math.log1p(v)),yMean=average(y);
    const denominator=values.reduce((sum,_,i)=>sum+(i-xMean)**2,0);
    const slope=denominator?y.reduce((sum,v,i)=>sum+(i-xMean)*(v-yMean),0)/denominator:0;
    return {available:true,level,ratio:count>=3?Math.exp(Math.max(-.7,Math.min(.7,slope*7))):1,days:count,first:sample[0].date,last:sample.at(-1).date,flatTrend:count<3,curve:sample.map(row=>row.direct/row.factor),reason:''};
  }

  function applyObservedFloor(values, observed){
    const floor=Number.isFinite(observed)&&observed>=0?Math.ceil(observed):0;
    if(!values.length||values[0]>=floor)return {values:[...values],raised:0};
    const original=values.reduce((a,b)=>a+b,0),total=Math.max(original,floor);
    return {values:[floor,...distributeInteger(total-floor,values.slice(1))],raised:total-original};
  }

  // Missing intraday components are estimates; conserve every observed order.
  function intradayComponents(snapshot, completion, smallShare, snapshots=[]){
    const count=value=>{const number=observedQuantity(value);return Number.isFinite(number)?number:null;};
    const gross=count(snapshot?.gross),small=count(snapshot?.small_to_big),direct=count(snapshot?.direct);
    const observed=Math.max(gross??0,(small??0)+(direct??0)),share=Math.max(0,Math.min(Number(smallShare)||0,1));
    const estimated=gross===null||small===null||direct===null||Math.abs(small+direct-observed)>.5;
    // Known components are lower bounds, not proportions to overwrite. Only
    // the unclassified part of a gross snapshot may use the reference share.
    const unclassified=Math.max(observed-(small??0)-(direct??0),0);
    let observedSmall=small!==null&&direct!==null?small+unclassified*share:
      small!==null?small:direct!==null?observed-direct:observed*share;
    // Allocate indivisible observed orders once. Ceil on both estimated parts
    // invents an order (e.g. 100 split at 1/3 becomes 34 + 67) and raises D1 floors.
    // Actual components are lower bounds and are never rounded or overwritten.
    if ([observed,small??0,direct??0].every(Number.isInteger))
      observedSmall=Math.min(observed-(direct??0),Math.max(small??0,Math.round(observedSmall)));
    const observedDirect=observed-observedSmall,rate=Number(completion);
    const total=observed/(Number.isFinite(rate)&&rate>0?Math.min(rate,1):1),remaining=Math.max(total-observed,0);
    const projectedSmall=Math.max(Math.round(observedSmall+remaining*share),Math.ceil(observedSmall));
    const projectedDirect=Math.max(Math.round(total)-projectedSmall,Math.ceil(observedDirect));
    const result={gross:projectedSmall+projectedDirect,small:projectedSmall,direct:projectedDirect,observed,observedSmall,observedDirect,estimated};
    if(!snapshots.length)return result;
    // Snapshots overlap. Keep each field's largest known count as a floor;
    // only the hourly snapshot is extrapolated by its own completion factor.
    const known=Object.fromEntries(['gross','small_to_big','direct'].map(field=>{
      const values=[snapshot,...snapshots].map(row=>count(row?.[field])).filter(value=>value!==null);
      return [field,values.length?Math.max(...values):null];
    }));
    const floor=intradayComponents(known,1,smallShare);
    if(floor.observed===observed&&known.small_to_big===small&&known.direct===direct)return result;
    // A newly known component replaces an older inferred split. Apply the
    // reference share only to the still-unobserved part of the projected total.
    return intradayComponents(known,floor.observed>0?floor.observed/Math.max(total,floor.observed):1,smallShare);
  }

  // Timestamps on a real hourly series are the only evidence for the observation hour.
  // The page build time only rules out future columns in a same-day export.
  function asOfHourlyBucket(bucket, metric, generatedAt) {
    if (!bucket || bucket.hourly_valid === false) return bucket;
    const stamp = String(generatedAt || '').match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):/);
    if (!stamp || stamp[1] !== bucket.date) return bucket;
    const limit = Number(stamp[2]), original = bucket.hours || [];
    const hours = original.filter(row => row.hour <= limit);
    if (hours.length === original.length) return bucket;
    const result = {...bucket, hours, last_hour: hours.reduce((end,row)=>Math.max(end,row.hour),-1)};
    const fields = metric === 'gross' ? ['gross','small_to_big','direct','lock'] : [metric];
    for (const field of fields) {
      // Older snapshots may only have component totals. They remain usable
      // when discarding zero-only future placeholders, not future sales.
      if (hours.length && hours.every(row=>Number.isFinite(row[field]) && row[field]>=0))
        result[field] = hours.reduce((sum,row)=>sum+row[field],0);
      else if (!hours.length || original.some(row=>row.hour>limit && row[metric]!==0))
        result[field] = null;
    }
    return result;
  }

  function usableHourlySnapshot(bucket, metric) {
    if (!bucket || bucket.hourly_valid === false || !(bucket[metric] > 0) ||
        !Number.isInteger(bucket.last_hour) || bucket.last_hour<0 || bucket.last_hour>23) return false;
    const hours = bucket.hours || [];
    return hours.length>0 && new Set(hours.map(row=>row.hour)).size===hours.length &&
      hours.every(row=>Number.isInteger(row.hour) && row.hour>=0 && row.hour<=bucket.last_hour &&
        Number.isFinite(row[metric]) && row[metric]>=0) &&
      Math.max(...hours.map(row=>row.hour))===bucket.last_hour &&
      hours.reduce((sum,row)=>sum+row[metric],0)===bucket[metric];
  }

  function allocateIntraday(values, observed, projected) {
    if (!values.length || !Number.isFinite(projected) || projected <= 0)
      return applyObservedFloor(values, observed).values;
    const first=Math.max(Math.round(projected),Math.ceil(observed)),before=values.reduce((a,b)=>a+b,0);
    return [first,...distributeInteger(Math.max(0,before-first),values.slice(1))];
  }

  function intradayReference({buckets=[],days=[],today,launchDate,dayType=()=>'',metric='gross'}){
    const totals=new Map(days.filter(row=>row.date<today).map(row=>[row.date,row[metric]])),curves=[];
    for(const bucket of buckets){
      if(bucket.hourly_valid===false||bucket.date<=launchDate||bucket.date>=today||!bucket.hours?.length)continue;
      const daily=totals.get(bucket.date),hours=Array(24).fill(0);
      if(!(daily>0))continue;
      let valid=true;
      for(const row of bucket.hours){if(!Number.isInteger(row.hour)||row.hour<0||row.hour>23||typeof row[metric]!=='number'||row[metric]<0||!Number.isFinite(row[metric])){valid=false;break;}hours[row.hour]+=row[metric];}
      if(!valid||Math.abs(hours.reduce((a,b)=>a+b,0)-daily)>.5)continue;
      let running=0;curves.push({date:bucket.date,values:hours.map(value=>(running+=value)/daily)});
    }
    const sameType=curves.filter(row=>dayType(row.date)===dayType(today)),selected=(sameType.length?sameType:curves).sort((a,b)=>a.date.localeCompare(b.date)).slice(-7);
    return {curve:selected.length?Array.from({length:24},(_,hour)=>selected.reduce((sum,row)=>sum+row.values[hour],0)/selected.length):[],days:selected.length,sameType:!!sameType.length};
  }

  function hourlyComparison(bucket, {today, dailyTotal, forecastTotal, completion}={}){
    const actual=Array(24).fill(null),forecast=Array(24).fill(null),counts=Array(24).fill(0);
    if(!bucket?.date||bucket.date>today||!bucket.hours?.length)return {actual,forecast};
    let last=-1;
    for(const row of bucket.hours){
      const hour=Number(row.hour),value=row.gross;
      if(!Number.isInteger(hour)||hour<0||hour>23||value==null||!Number.isFinite(Number(value))||Number(value)<0)return {actual,forecast};
      counts[hour]+=Number(value);last=Math.max(last,hour);
    }
    const observed=counts.reduce((a,b)=>a+b,0),ongoing=bucket.date===today;
    const terminal=ongoing?Math.max(Number(forecastTotal)||0,observed):dailyTotal!=null&&Number.isFinite(Number(dailyTotal))?Number(dailyTotal):observed;
    if(!(terminal>0)||terminal<observed)return {actual,forecast,date:bucket.date,last,observed,terminal};
    let running=0;
    for(let hour=0;hour<=last;hour++){running+=counts[hour];actual[hour]=running/terminal;}
    if(!ongoing&&terminal===observed)for(let hour=last+1;hour<24;hour++)actual[hour]=1;
    if(ongoing&&last<23&&typeof completion==='function'){
      const cut=actual[last],refCut=completion(last);forecast[last]=cut;
      for(let hour=last+1;hour<24;hour++)forecast[hour]=Math.min(cut+(1-cut)*Math.max(completion(hour)-refCut,0)/Math.max(1-refCut,.0001),1);
      forecast[23]=1;
    }
    return {actual,forecast,date:bucket.date,last,observed,terminal,ongoing};
  }

  return {
    weightedObserved,
    observedQuantity,
    observedRate,
    observedRatio,
    launchCompletion,
    referenceParameter,
    forecastWindows,
    launchStage,
    smallStage,
    sourceBlockingIssues,
    launchRowIssues,
    launchParameterTerminal,
    launchProgressTerminal,
    launchSmallInput,
    launchD1Input,
    stretchCompletion,
    launchDailyReference,
    adaptLaunchDailyOrders,
    launchComponentShape,
    splitLaunchSources,
    normalizedShapeSimilarity,
    launchHourlyItem,
    applyObservedFloor,
    asOfHourlyBucket,
    usableHourlySnapshot,
    allocateIntraday,
    intradayReference,
    intradayComponents,
    hourlyComparison,
    launchDirectBaseline,
    launchDirectObservations,
    recentSteadyBaseline,
    defaultBridgeWeights,
    bridgeWeightTokens,
    resolveBridgeWeights,
    dailySlope,
    recentDailySlopeEvidence,
    launchDailySlopeEvidence,
    launchCumulativeRate,
    alignedLaunchDaily,
    alignedLaunchRate,
    launchOutcomeRate,
    adjustLaunchWeights,
    energySimilarity,
    smallDailyEvidence,
    anchoredAllocate,
    completedSmallOrderDays,
    smallExtensionRows,
    launchExtensionRows,
    extendLaunchScenario,
    DEFAULT_COMPLETION_FLOOR,
    protectCompletion,
    distributeInteger,
    genericDailyShape,
    genericHourlyCompletion,
    isKnownAttribute,
    vehicleMatch,
    vehicleScoreRules,
    scoredEvidence,
    fixedWeightEvidence,
    closeness,
    adaptSmallDailyOrders,
    alignBlindDays,
    smallReferenceScore,
    smallScoreObservation,
    smallScoreWeights,
    smallHourlyScoreWeights,
    releaseStartHour,
    releaseHourForTarget,
    smallHourlyStart,
    hourlyDistance,
    smallReferenceAvailable,
    smallHourlyCurve,
    smallHourlyReferenceScore,
    smallHourlyForecast,
    steadyReferenceScore, steadyScoreWeights, steadyReferenceStart, steadyMonthlyAllocation,
    releaseWeeks,
    alignedReleaseCurves,
  };
});
