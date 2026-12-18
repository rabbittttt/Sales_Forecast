// Included inside the launch workspace by lab_engine.py only. Keep all adjustments
// local to one comparison. Never edit the shared specs or the official raw parts.
function researchLaunchScore({item, task, target, specs, rawParts}) {
  const adaptive = config.scoring === 'adaptive';
  const conversion = task === 'conversion', share = task === 'direct_share';
  const weights = new Map(specs.map(([, key, weight]) => [key, weight]));
  if (!rawParts.some(p => p.key === 'price')) weights.delete('price');
  let evidence = rawParts, eligible = true, missingSignalWeight = 0;
  function finish() {
    // Reserve a neutral share for candidate-only gaps. It is never evidence
    // for eligibility or coverage, and never increases series or price weight.
    const reserve = {key:'missingSignal',weight:missingSignalWeight,value:.5};
    const scored = window.ForecastMath.scoredEvidence(missingSignalWeight ? [...evidence,reserve] : evidence);
    const {score} = scored;
    const parts = missingSignalWeight ? scored.parts.filter(p=>p.key!==reserve.key) : scored.parts;
    const effectiveWeight = scored.effectiveWeight - missingSignalWeight;
    const configuredWeight = [...weights.values()].reduce((sum, value) => sum + value, 0);
    parts.sort((a, b) => b.contribution - a.contribution);
    return {parts, score:effectiveWeight ? score : -1, effectiveWeight, configuredWeight, eligible,
      coverage: configuredWeight ? effectiveWeight / configuredWeight : 0};
  }
  if (!specs.length || task === 'hourly' || !adaptive && (config.scoring !== 'levels' || !(conversion || share))) {
    return finish();
  }

  const {days, d1, d2} = actualSignals(target);
  const n = days.length;
  const closed = Math.max(0, Math.min(Number(item.days) || 0, dayIndexForDate(item.launch_date, launchScoreCutoff())));
  const small = conversion || task === 'small_progress';
  const direct = share || task === 'direct_progress';
  const shape = small ? 'dnSmallShape' : 'dnDirectShape';
  const slope = 'recentDailySlope';
  const extra = [];
  let slopeAvailability = 1;

  if (adaptive) {
    // Keep qualification checks in scoreEligibility. Only remove constant points.
    if (task === 'daily' || task === 'small_progress' || task === 'direct_progress') weights.delete('curve');
    if (conversion) weights.delete('final');
    if (!(observed(target.small) > 0)) weights.delete('size');
    if (small || direct) {
      // An imported calendar row with a blank quantity is not an observation.
      const field = small ? 'small_to_big' : 'direct';
      const first = observed(d1?.[field]), second = observed(d2?.[field]);
      if (!Number.isFinite(ratio(first, d1?.gross)) && !(small && Number.isFinite(ratio(first, target.small)))) {
        weights.delete(small ? 'earlySmall' : 'earlyDirect');
      }
      if (!Number.isFinite(ratio(second, d2?.gross)) && !(first + second > 0)) {
        weights.delete(small ? 'smallSlope' : 'directSlope');
      }
    }
    if (n < 3) weights.delete('dailySlopeMatch');
    if (![d1, d2].some(row => Number.isFinite(ratio(row?.daily_cancel, target.small)))) weights.delete('earlyCancel');

    // Reuse the official two-calendar, closing-day alignment. D2/D1 already
    // has its own indicator. Each later pair counts once, the latest three twice.
    if (slopeTasks[task]) {
      weights.delete(slope);
      const spec = scoreSpecs[task].find(([, key]) => key === slope);
      if (n >= 3 && spec?.[2] > 0) {
        const [label, field, refField] = slopeTasks[task];
        const {factor, series} = launchScoreCalendar(target);
        const cacheKey = 'adaptive.' + field;
        if (!series.has(cacheKey)) {
          const current = days.map(row => row[field]);
          const currentFactor = i => factor(target.launchDate, i);
          const pairs = (reference, referenceDays, referenceFactor) => window.ForecastMath.dailySlopePairs({
            current, currentDays: target.days, currentFactor, reference, referenceDays, referenceFactor,
          }, true).filter(pair => pair.i > 1);
          series.set(cacheKey, {pairs, available: pairs(current, target.days, currentFactor).length});
        }
        const {pairs, available} = series.get(cacheKey);
        if (available) {
          const count = Math.min(available, 3);
          weights.set(slope, spec[2] * count / 3);
          const matched = pairs((item[refField] || []).slice(0, closed), item.days, i => factor(item.launch_date, i));
          if (matched.length) {
            slopeAvailability = Math.min(matched.length, count) / count;
            const terms = matched.concat(matched.slice(-3));
            const value = terms.reduce((sum, pair) => sum + pair.similarity, 0) / terms.length;
            extra.push({key:slope, label:label + '全程日环比', value, evidence:matched.length + ' 组有效日环比'});
          }
        }
      }
    }
  }

  // Compare levels over exactly the same D1…Dn prefix. Never substitute a
  // reference's final conversion/share, shorten a prefix, or fill a missing day.
  function level(reference) {
    if (reference && (!(closed >= n) || item.d1_valid === false || item.d2_valid === false || item.d12_valid === false)) return NaN;
    const values = conversion ? item.daily_small : item.daily_direct;
    let total = conversion ? observed(reference ? item.small : target.small) : 0;
    let sum = 0;
    for (let i = 0; i < n; ++i) {
      const value = observed(reference ? values?.[i] : days[i][conversion ? 'small_to_big' : 'direct']);
      if (!Number.isFinite(value)) return NaN;
      if (share) {
        const gross = observed(reference ? item.daily_orders?.[i] : days[i].gross);
        if (!(gross >= value)) return NaN;
        total += gross;
      }
      sum += value;
    }
    return sum <= total ? ratio(sum, total) : NaN;
  }
  const levelKey = conversion ? 'cumulativeConversion' : 'cumulativeDirectShare';
  if ((conversion || share) && n >= 3) {
    const current = level(false);
    if (Number.isFinite(current)) {
      let allocation = 0;
      for (const key of [shape, slope]) {
        if (!(weights.get(key) > 0)) continue;
        const half = weights.get(key) / 2;
        weights.set(key, half);
        allocation += half;
      }
      weights.set(levelKey, allocation);
      const reference = level(true);
      if (Number.isFinite(reference)) {
        extra.push({key:levelKey, label:conversion ? '同龄累计小转大率' : '同龄累计直接大定占比',
          value:closeness(current, reference, conversion ? .02 : .03), current, reference,
          evidence:'D1～D' + n + ' 同龄累计'});
      }
    }
  }
  if (adaptive && (small || direct)) {
    // Zero can supply a valid rate above, but cannot normalize an all-zero curve.
    const sum = days.reduce((total, day) => total + observed(day[small ? 'small_to_big' : 'direct']), 0);
    if (n < 3 || !(sum > 0)) weights.delete(shape);
  }
  evidence = rawParts.filter(p => weights.has(p.key) && !(adaptive && p.key === slope)).concat(extra).map(p => {
    const part = {...p, weight:weights.get(p.key) * (p.key === slope ? slopeAvailability : 1)};
    if (adaptive && p.key === 'energy') {
      const tokens = value => new Set(String(value).split(/[\s/、,，+|]+/).filter(Boolean));
      const left = tokens(target.energy), right = tokens(item.energy);
      const union = new Set([...left, ...right]).size;
      if (union) part.value = .55 + .45 * [...left].filter(word => right.has(word)).length / union;
    }
    return part;
  });
  if (adaptive && d1 && (small || direct)) {
    const keys = small ? ['earlySmall', 'smallSlope', shape, slope, levelKey] : ['earlyDirect', 'directSlope', shape, slope, levelKey];
    for (const key of keys) {
      const weight = weights.get(key);
      if (weight > 0) missingSignalWeight += Math.max(0,weight-(evidence.find(p=>p.key===key)?.weight||0));
    }
    if (keys.some(key => weights.get(key) > 0)) eligible = evidence.some(p => keys.includes(p.key) && p.weight > 0);
  }
  return finish();
}
