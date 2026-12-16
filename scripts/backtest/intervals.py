"""Out-of-time prediction intervals and matched reporting times for one replay source."""
from __future__ import annotations

from collections import defaultdict
from math import ceil, floor, isclose
from statistics import mean

from replay import quantity

COVER = 80
MIN_HISTORY = 10
MIN_PAIRED = 5
MAX_WAPE = 15
WEEKS = ('W4', 'W3', 'W2', 'W1')
RULES = [
    f'同方法、目标和时点仅取截止日前已结算的其他活动。至少 {MIN_HISTORY} 个活动才给出 {COVER}% 目标区间，'
    '不足时仅列历史 MAE、WAPE。',
    '每次绝对误差除以预测量（最小分母 1 台），从小到大取第 ⌈0.8 × (样本数 + 1)⌉ 项，'
    '乘当次预测量（最小 1 台）得到上下幅度。向外取整，下限最低为 0。',
    '实测覆盖率只计后续有实绩的有效区间，含边界。真实零计入误差，实绩总和为零时 WAPE 留空。',
    '开订后分时、固定钟点和各日收盘分组。相邻列对比取两时点共同活动，区间宽度只比两边均有区间的活动。'
    '改善为绝对误差减少量，修订为前后预测之差的绝对值。',
    '平销按同一验真周从 W4 比到 W1，四周累计单列。每组每个活动只取最近一条可比结果。',
    f'时点结论取至少 {MIN_PAIRED} 个共同活动可比的最长连续时点组。并列取样本多、时间早的一组。'
    f'共同区间留出至少 {MIN_HISTORY} 个，连续两次 WAPE ≤ {MAX_WAPE}% 且实测覆盖率 ≥ {COVER}%，首次达标取前一个时点。'
    '最低 WAPE 时点需逐个剔除活动后仍唯一最低。',
]


def _series(row):
    if row['stage'] == 'steady':
        return '同周锁单' if row['metric'] in WEEKS else '四周锁单'
    if row.get('hours') is not None:
        return '开订后分时'
    return '固定钟点' if row.get('hourEnd') is not None or row.get('hourBasis') == '固定钟点' else '收盘'


def _activity(row):
    return row.get('activity') or row['model']


def _settled(row):
    return row.get('settled') or row.get('periodEnd') or ''


def _clock(row):
    return row['cutoff'], row['hourEnd'] if type(row.get('hourEnd')) is int else 24


def _observed(row):
    """A target is eligible to verify only after a genuine forecast was possible."""
    if row.get('mismatch') or row.get('status', '可评分') != '可评分' or row.get('skip') or row.get('pending'):
        return False
    if not (quantity(row.get('prediction')) and quantity(row.get('actual'))):
        return False
    if _series(row) in ('开订后分时', '固定钟点') and not (type(row.get('hourEnd')) is int and 0 <= row['hourEnd'] <= 23):
        return False
    return _clock(row) < (_settled(row), 23)


def _absolute(row):
    return abs(row['prediction'] - row['actual'])


def _errors(rows):
    absolute = sum(map(_absolute, rows))
    total = sum(r['actual'] for r in rows)
    return absolute / len(rows) if rows else None, 100 * absolute / total if total else None


def _hit(row):
    if row.get('pending'):
        return None
    a, b, truth = (row.get(key) for key in ('lower', 'upper', 'actual'))
    if all(quantity(v) for v in (a, b, truth)) and a <= b:
        return a <= truth <= b
    return None


def coverage(rows):
    """Percent of verified intervals covering the actual, inclusive at either endpoint."""
    hits = [hit for row in rows if (hit := _hit(row)) is not None]
    return 100 * sum(hits) / len(hits) if hits else None


def _annotate_one(row, history):
    n = len(history)
    mae, wape = _errors(history)
    row.update(historyN=n, historyMAE=mae, historyWAPE=wape, lower=None, upper=None,
               width=None, hit=None, intervalReason='')
    if row.get('mismatch'):
        row['intervalReason'] = '方案 A 核对异常'
    elif row.get('skip') or not quantity(row.get('prediction')):
        row['intervalReason'] = row.get('skip') or row.get('reason') or '未出数'
    elif n < MIN_HISTORY:
        row['intervalReason'] = f'历史仅 {n} 个活动，至少需 {MIN_HISTORY} 个'
    else:
        scores = sorted(_absolute(r) / max(1, r['prediction']) for r in history)
        radius = scores[ceil((n + 1) * COVER / 100) - 1] * max(1, row['prediction'])
        # Avoid widening an integer endpoint by one vehicle on a floating-point round trip.
        lower = max(0, floor(round(row['prediction'] - radius, 9)))
        upper = ceil(round(row['prediction'] + radius, 9))
        row.update(lower=lower, upper=upper, width=upper - lower)
        if _observed(row):
            row['hit'] = _hit(row)


def _point_key(row):
    return row['stage'], row['metric'], row['method'], _series(row), row['label']


def annotate(rows, history=()):
    """Attach bounds in place without reading any unclosed target into its calibration."""
    groups = defaultdict(list)
    for row in rows:
        groups[_point_key(row)].append(row)
    extra = defaultdict(list)
    for row in history:
        key = _point_key(row)
        if key in groups:
            extra[key].append(row)
    for key, group in groups.items():
        # Two clocks: order by forecast time, but admit residuals by settlement time.
        donors = filter(_observed, group + extra[key])
        pending = iter(sorted(donors, key=lambda r: (_settled(r), _clock(r))))
        ready = next(pending, None)
        latest = {}
        for row in sorted(group, key=_clock):
            while ready is not None and _settled(ready) < row['cutoff']:
                latest[_activity(ready)] = ready
                ready = next(pending, None)
            _annotate_one(row, [item for key, item in latest.items() if key != _activity(row)])
    return rows


def _stats(rows, held):
    mae, wape = _errors(rows)
    return dict(n=len(rows), mae=mae, wape=wape, intervalN=len(held), coverage=coverage(held),
                width=mean(r['upper'] - r['lower'] for r in held) if held else None)


def _target(row):
    # A later forecast for another natural week is not a revision of this target.
    return _activity(row), _settled(row), row.get('periodStart') or '', row.get('periodEnd') or ''


def _matched(groups):
    """Collect increasing, same-actual checkpoints, once per independent activity."""
    common = set.intersection(*(set(group) for group in groups))
    by_activity = {}
    for key in sorted(common):
        path = [group[key] for group in groups]
        if any(a['actual'] != b['actual'] or _clock(a) >= _clock(b) for a, b in zip(path, path[1:])):
            continue
        by_activity[key[0]] = path
    return list(by_activity.values())


def _matched_stats(labels, paths):
    held = [path for path in paths if all(_hit(r) is not None for r in path)]
    return [dict(label=label, **_stats([p[i] for p in paths], [p[i] for p in held]))
            for i, label in enumerate(labels)]


def _compare(base, labels, paths, result):
    left, right = _matched_stats(labels, paths)
    cases = []
    for a, b in paths:
        cases.append(dict(**base, label=labels[0], nextLabel=labels[1], activity=_activity(a),
                          model=a['model'], cutoff=a['cutoff'], nextCutoff=b['cutoff'],
                          periodStart=a.get('periodStart'), periodEnd=a.get('periodEnd'),
                          actual=a['actual'], prediction=a['prediction'], nextPrediction=b['prediction'],
                          improvement=_absolute(a) - _absolute(b), revision=abs(b['prediction'] - a['prediction'])))
    result['cases'].extend(cases)
    result['comparisons'].append(dict(
        **base, **left, nextLabel=labels[1], nextMAE=right['mae'], nextWAPE=right['wape'],
        nextWidth=right['width'], nextCoverage=right['coverage'],
        improvement=mean(c['improvement'] for c in cases) if cases else None,
        revision=mean(c['revision'] for c in cases) if cases else None,
    ))


def _cohort(labels, groups):
    # Find the longest comparable window using support alone, never forecast quality.
    # Intersections cannot grow when extending a window.
    best = None
    start = 0
    for end in range(1, len(labels)):
        while start < end:
            window = labels[start:end+1]
            paths = _matched([groups[t] for t in window])
            if len(paths) >= MIN_PAIRED:
                if best is None or (len(window), len(paths)) > (len(best[0]), len(best[1])):
                    best = window, paths
                break
            start += 1
    return best or (labels, _matched([groups[t] for t in labels]))


def _stable_lowest(paths, index):
    # With identical targets at all times, WAPE rankings equal total absolute error rankings.
    sums = [sum(map(_absolute, group)) for group in zip(*paths)]
    total = sum(path[0]['actual'] for path in paths)
    for path in paths:
        if total <= path[0]['actual']:
            return False
        winner = sums[index] - _absolute(path[index])
        for i, row in enumerate(path):
            other = sums[i] - _absolute(row)
            if i != index and (other < winner or isclose(other, winner)):
                return False
    return True


def _decision(base, labels, groups):
    labels, paths = _cohort(labels, groups)
    stats = _matched_stats(labels, paths)
    n = len(paths)
    held = stats[0]['intervalN']
    decision = dict(**base, labels=labels, n=n, intervalN=held, cohort=stats, first=None, firstWAPE=None,
                    firstCoverage=None, best=None, bestWAPE=None, lowest=[], reason='')
    if len(labels) > 1 and stats[0]['wape'] is not None:
        minimum = min(r['wape'] for r in stats)
        lowest = [r['label'] for r in stats if isclose(r['wape'], minimum)]
        decision.update(lowest=lowest, bestWAPE=minimum)
    if len(labels) < 2:
        decision['reason'] = '仅一个时点，无法比较'
    elif n < MIN_PAIRED:
        decision['reason'] = f'共同活动不足 {MIN_PAIRED} 个'
    elif stats[0]['wape'] is None:
        decision['reason'] = '共同样本实绩合计为零，WAPE 不可用'
    else:
        lowest = decision['lowest']
        reasons = []
        if len(lowest) == 1 and _stable_lowest(paths, labels.index(lowest[0])):
            decision['best'] = lowest[0]
        else:
            reasons.append('最低误差并列或随单个活动变化')
        if held < MIN_HISTORY:
            reasons.append(f'共同留出区间不足 {MIN_HISTORY} 个')
        else:
            for a, b in zip(stats, stats[1:]):
                if all(r['wape'] <= MAX_WAPE and r['coverage'] >= COVER for r in (a, b)):
                    decision.update(first=a['label'], firstWAPE=a['wape'], firstCoverage=a['coverage'])
                    break
            else:
                reasons.append('无连续两次达标的时点')
        decision['reason'] = '，'.join(reasons)
    return decision


def _order(row):
    if row['metric'] in WEEKS:
        return WEEKS.index(row['metric'])
    if row.get('hours') is not None:
        return row['hours']
    if _series(row) == '固定钟点':
        return _clock(row)[1]
    return row['day']


def timing(rows):
    """Describe point populations separately from paired and common-cohort comparisons."""
    result = dict(rules=RULES, points=[], comparisons=[], decisions=[], cases=[])
    singles = defaultdict(dict)
    series = defaultdict(lambda: defaultdict(dict))
    orders = {}
    for row in rows:
        stage, metric, method, kind, label = _point_key(row)
        point = singles[_point_key(row)]
        if stage == 'steady':
            label = metric
            if metric in WEEKS:
                metric = 'W'
        key = stage, metric, method, kind
        group = series[key][label]
        orders[key, label] = _order(row)
        if _observed(row):
            point[_target(row)] = row
            if metric != 'W' or (row.get('periodStart') and row.get('periodEnd')):
                group[_target(row)] = row

    for (stage, metric, method, kind, label), group in singles.items():
        valid = [p[0] for p in _matched([group])]
        stats = _stats(valid, [r for r in valid if _hit(r) is not None])
        result['points'].append(dict(stage=stage, metric=metric, method=method, series=kind, label=label, **stats))

    for key, groups in sorted(series.items()):
        base = dict(zip(('stage', 'metric', 'method', 'series'), key))
        labels = sorted(groups, key=lambda t: orders[key, t])
        for a, b in zip(labels, labels[1:]):
            _compare(base, (a, b), _matched([groups[a], groups[b]]), result)
        result['decisions'].append(_decision(base, labels, groups))
    result['cases'].sort(key=lambda r: -abs(r['improvement']))
    return result
