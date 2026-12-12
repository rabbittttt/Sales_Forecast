"""Out-of-time comparisons for the existing checkpoint records. No production overrides."""
from __future__ import annotations

from collections import defaultdict
from itertools import chain
from statistics import median

from core.model_identity import has_reservation
from replay import DAY, as_date, quantity

BASELINE = {'small': '小订预测', 'launch': '进度法', 'steady': '滚动平销'}
RULE = '择优规则'
MIN_FOLD = 3
MIN_GAIN = 2  # percentage points of WAPE
PREFIX = {'small': '小订', 'launch': '首销', 'steady': '平销'}


def _cell(r):
    return r['stage'], r['label'], r['metric']


def _origin(r):
    # Within a cell: partial opening weeks and subsequent Mondays are distinct targets.
    return r.get('activity') or r['model'], r['cutoff'], r.get('hourEnd'), r.get('periodStart'), r.get('periodEnd')


def _complete(values):
    total = 0
    for value in values:
        if not quantity(value):
            return None
        total += value
    return total


def _observed(edition, row, model, start):
    if not start or row.get('skip'):
        return None
    if row.get('hourEnd') is not None or row.get('hours'):
        # Fixed wall clock and elapsed hours are different experiments.
        first, _, _ = edition.small_hour(model, start, 1)
        if first is None:
            return None
        end = first + row['hours'] - 1 if row.get('hours') else row['hourEnd']
        if not first <= end < 24:
            return None
        points = edition.hourly.get((model, start), {})
        value = _complete(points.get(h) for h in range(first, end + 1))
        # Fixed-time checkpoints are only issued after opening (same rule as checkpoints).
        return value if row.get('hours') or value else None
    observations = edition.terminal_days.get((model, row['metric']), {})
    return _complete(observations.get(start + i * DAY) for i in range(row['day']))


def _typical(edition, row, cutoff):
    """Median completion at the same cutoff type. Only a prior activity can supply a denominator."""
    prefix = PREFIX[row['stage']]
    ratios = {}
    for name, master in edition.masters.items():
        if name == row['model']:
            continue
        end = as_date(master.get(prefix + '结束'))
        if not end or end >= cutoff:
            continue
        start = as_date(master.get(prefix + '开始'))
        if not start or start + (row['day'] - 1) * DAY >= end:
            continue
        if row['metric'] == 'small_to_big' and has_reservation(master) is False:
            continue
        total = edition.terminal(name, row['metric'])
        if not total:
            continue  # A true zero terminal has no defined completion rate.
        value = _observed(edition, row, name, start)
        if quantity(value) and value <= total:
            ratios[name] = value / total
    ratio = median(ratios.values()) if ratios else None
    extra = dict(ratio=ratio, ratioN=len(ratios), ratioModels=sorted(ratios))
    if row['observed'] is None:
        return _alternative(row, '典型进度', None, row.get('skip') or '缺少同口径累计量', **extra)
    if not ratio:
        return _alternative(row, '典型进度', None, '历史进度中位数为零' if ratios else '暂无同口径已结算进度', **extra)
    return _alternative(row, '典型进度', int(row['observed'] / ratio + .5), '', **extra)


def _week(edition, row, cutoff, start, weeks):
    sunday = cutoff - (cutoff.weekday() + 1) % 7 * DAY
    since = sunday - (7 * weeks - 1) * DAY
    first, last = as_date(row['periodStart']), as_date(row['periodEnd'])
    # Never use launch locks, incomplete weeks or prorated observations to fill holes.
    amount = edition.steady_actual(row['model'], since, sunday) if start and start <= since else None
    rate = amount / (weeks * 7) if quantity(amount) else None
    forecast = int(rate * ((last - first).days + 1) + .5) if rate is not None else None
    return _alternative(row, '最近完整周' if weeks == 1 else '近四周日均', forecast,
                        '' if forecast is not None else f'缺少前{weeks}个完整自然周平销锁单',
                        rate=rate, rateFrom=since.isoformat(), rateTo=sunday.isoformat())


def _alternative(origin, method, prediction, reason, **extra):
    # A new method has no production reference weights, sensitivity scenarios or parameters.
    fields = ('model', 'stage', 'metric', 'label', 'day', 'cutoff', 'asOf', 'hours', 'hourBasis',
              'hourEnd', 'skip', 'periodStart', 'periodEnd', 'activity', 'observed', 'settled',
              'actual', 'pending', 'baseline', 'basePrediction', 'batch', 'source', 'parameterVersion')
    row = {key: origin[key] for key in fields if key in origin}
    actual = row.get('actual')
    if not quantity(actual):
        status, reason = '缺实绩', '验真期未结束' if row['pending'] else '缺少有效终值或完整区间锁单实绩'
    else:
        status = '未出数' if prediction is None else '可评分'
    return dict(row, method=method, prediction=prediction, status=status, reason=reason,
                error=prediction - actual if status == '可评分' else None, **extra)


def baselines(edition, rows):
    """Return new records. Missing outcomes must not prevent computing a point forecast."""
    starts = defaultdict(list)
    for model, record in edition.masters.items():
        starts[record.get('primary_generation') or model].append(as_date(record.get('平销开始')))
    results = []
    groups = defaultdict(list)
    for row in rows:
        groups[_cell(row), _origin(row)].append(row)
    for raw in groups.values():
        row = raw[0]
        stage, model, cutoff = row['stage'], row['model'], as_date(row['cutoff'])
        baseline = BASELINE[stage]
        default = next((r.get('prediction') for r in raw if r['method'] == baseline), None)
        if stage == 'steady':
            start = max(starts[model]) if starts[model] and all(starts[model]) else None
            end = as_date(row['periodEnd'])
            observed = edition.steady_actual(model, start, cutoff) if start and start <= cutoff else None
        else:
            master = edition.masters.get(model, {})
            start = as_date(master.get(PREFIX[stage] + '开始'))
            end = as_date(master.get(PREFIX[stage] + '结束'))
            observed = None
            if start and start + (row['day'] - 1) * DAY == cutoff and end and cutoff < end:
                if row['metric'] != 'small_to_big' or has_reservation(master) is not False:
                    observed = _observed(edition, row, model, start)
        metadata = dict(activity=row.get('activity') or f"{stage}|{model}|{start or ''}",
                        settled=end.isoformat() if end else None, pending=bool(end and end >= edition.as_of),
                        observed=observed, baseline=baseline, basePrediction=default)
        original = [dict(r, **metadata) for r in raw]
        results.extend(original)
        if stage == 'steady':
            results.extend(_week(edition, original[0], cutoff, start, w) for w in (1, 4))
        else:
            results.append(_typical(edition, original[0], cutoff))
    return results


def _groups(rows):
    out = defaultdict(dict)
    for row in rows:
        key = _origin(row)
        out[_cell(row)].setdefault(key, {})[row['method']] = row
    return out


def _error(row):
    return row['prediction'] - row['actual']


def _wape(rows):
    denominator = sum(r['actual'] for r in rows)
    return 100 * sum(abs(_error(r)) for r in rows) / denominator if denominator else None


def _valid(row):
    return (row and not row.get('pending') and quantity(row.get('actual'))
            and quantity(row.get('prediction')))


def _gain(groups, base, method):
    old = [g[base] for g in groups]
    new = [g[method] for g in groups]
    wins = sum(abs(_error(b)) < abs(_error(a)) for a, b in zip(old, new))
    before, after = _wape(old), _wape(new)
    return (before - after if before is not None else None), wins


def _decide(prior, current, baseline):
    alternatives = sorted(method for method, row in current.items()
                          if method not in {baseline, RULE} and quantity(row.get('prediction')))
    if not alternatives:
        return baseline, 0, '备选方法未出数'
    # One independent observation per campaign; new rolling weeks replace older ones.
    methods = [baseline, *alternatives]
    common = [g for g in prior if all(_valid(g.get(m)) for m in methods)]
    n = len(common)
    if n < 2 * MIN_FOLD:
        return baseline, n, '可比活动不足'
    common.sort(key=lambda g: g[baseline]['settled'])
    boundary = common[-MIN_FOLD][baseline]['settled']
    holdout = [g for g in common if g[baseline]['settled'] >= boundary]
    first_cutoff = min(g[baseline]['cutoff'] for g in holdout)
    train = [g for g in common if g[baseline]['settled'] < first_cutoff]
    if len(train) < MIN_FOLD:
        return baseline, n, '独立留出不足'
    # Choose the challenger on training only. A failed holdout means fallback, no second try.
    scores = {m: _gain(train, baseline, m) for m in alternatives}
    if any(gain is None for gain, _ in scores.values()):
        return baseline, n, '训练实绩总量为零'
    winner = max(scores, key=scores.get)
    gain, wins = scores[winner]
    if gain < MIN_GAIN or wins * 2 <= len(train):
        return baseline, n, '训练改善不足'
    gain, wins = _gain(holdout, baseline, winner)
    if gain is None or gain < MIN_GAIN or wins * 2 <= len(holdout):
        return baseline, n, '留出改善不稳定'
    return winner, n, '训练和留出均改善'


def recommendations(history, candidates):
    """Walk forward. Apply to one live group, or to many historical groups in a single pass."""
    archive = _groups(r for r in history if r['method'] != RULE and r.get('settled') and not r.get('pending'))
    results = []
    for cell, groups in _groups(candidates).items():
        baseline = BASELINE[cell[0]]
        pool = [group for group in archive[cell].values() if _valid(group.get(baseline))]
        pool.sort(key=lambda g: (g[baseline]['settled'], g[baseline]['cutoff']))
        i, latest = 0, {}
        for origin, current in sorted(groups.items(), key=lambda entry: entry[0][1]):
            activity, cutoff = origin[:2]
            while i < len(pool) and pool[i][baseline]['settled'] < cutoff:
                row = pool[i][baseline]
                if row['cutoff'] < cutoff:
                    latest[row.get('activity') or row['model']] = pool[i]
                i += 1
            if baseline not in current:
                continue
            selected, support, decision = _decide((g for a, g in latest.items() if a != activity), current, baseline)
            chosen = current[selected]
            if chosen.get('prediction') is None:
                decision += '，基准未出数'
            results.append(dict(chosen, method=RULE, selected=selected, support=support,
                                decision=decision, baseline=baseline, basePrediction=current[baseline].get('prediction')))
    return results


def enrich(edition, rows, history=()):
    candidates = baselines(edition, rows)
    return candidates + recommendations(chain(history, candidates), candidates)


def _delta(value, base):
    return value - base if value is not None and base is not None else None


def _verdict(method, base, paired, changes, delta, wins, losses):
    if method == base:
        return '基准'
    if not paired:
        return '无可比实绩'
    if method == RULE and not changes:
        return '沿用基准'
    if delta is None:
        return '实绩总量为零'
    if delta >= 0:
        return '未改善'
    independent = {r.get('activity') or r['model'] for r in (changes if method == RULE else paired)}
    if len(independent) < MIN_FOLD:
        return '改善样本不足'
    if wins <= losses:
        return '改善不稳定'
    return '择优后改善' if method == RULE else '同样本误差下降'


def summarize(rows):
    """Percent fields use 0–100 units; differences are method minus baseline in points.

    Error columns compare the intersection across *all* methods. Paired columns
    separately evaluate the deployed decision rule against its baseline even if
    another method could not forecast that case.
    """
    output = []
    for (stage, label, metric), origins in _groups(rows).items():
        methods = sorted({m for group in origins.values() for m in group})
        baseline = BASELINE[stage]
        groups = list(origins.values())
        common = [g for g in groups if all(_valid(g.get(m)) for m in methods)]
        base_wape = _wape([g[baseline] for g in common]) if baseline in methods else None
        for method in methods:
            sample = [g[method] for g in common]
            n = len(sample)
            worst = max(sample, key=lambda r: abs(_error(r)), default=None)
            wape = _wape(sample)
            valid = sum(1 for g in groups if _valid(g.get(method)))
            targets = [next(iter(g.values())) for g in groups]
            pending = sum(bool(r.get('pending')) for r in targets)
            observed = [r['actual'] for r in targets if not r.get('pending') and quantity(r.get('actual'))]
            pairs = [g for g in groups if _valid(g.get(method)) and _valid(g.get(baseline))]
            paired = [g[method] for g in pairs]
            paired_base = [g[baseline] for g in pairs]
            pair_wape, pair_base = _wape(paired), _wape(paired_base)
            delta = _delta(pair_wape, pair_base)
            changes = [r for r in paired if method == RULE and r.get('selected') != baseline]
            wins = sum(abs(_error(a)) < abs(_error(b)) for a, b in zip(paired, paired_base))
            losses = sum(abs(_error(a)) > abs(_error(b)) for a, b in zip(paired, paired_base))
            output.append(dict(
                stage=stage, label=label, metric=metric, method=method, baseline=baseline,
                total=len(groups), valid=valid, pending=pending, missing=len(groups) - len(observed) - pending,
                zero=observed.count(0), noForecast=len(observed) - valid,
                coverage=100 * valid / len(observed) if observed else None,
                n=n, activities=len({r.get('activity') or r['model'] for r in sample}),
                mae=sum(abs(_error(r)) for r in sample) / n if n else None, wape=wape,
                bias=sum(_error(r) for r in sample) if n else None,
                worst=f"{worst['model']} · {worst['cutoff']}" if worst else None,
                worstError=_error(worst) if worst else None, baseWape=base_wape,
                deltaWape=_delta(wape, base_wape), pairedN=len(pairs),
                pairedActivities=len({r.get('activity') or r['model'] for r in paired}),
                pairedWape=pair_wape, pairedBaseWape=pair_base, pairedDelta=delta,
                switches=len(changes), wins=wins, losses=losses,
                decision=_verdict(method, baseline, paired, changes, delta, wins, losses)))
    return output
