"""Sequential forecast-minus-actual accounting on the existing replay rows.

The order matters. Progress replaces the two component completion rates in
turn. Parameter forecasts replace conversion first (also affecting direct
orders), then direct share. Keep any gap to the original calculator output
as a residual, never as a cause. Counterfactuals do not feed recommendations.
"""
from collections import OrderedDict, defaultdict
from math import floor

from replay import quantity


def reconcile(prediction, actual, replacements=()):
    """Each replacement is (factor, updated point forecast), in evaluation order."""
    if not (quantity(prediction) and quantity(actual)):
        return {'steps': [], 'unexplained': None}
    steps, before = [], prediction
    for name, after in replacements:
        if not quantity(after):
            break
        steps.append(dict(name=name, before=before, after=after, contribution=before - after))
        before = after
    return {'steps': steps, 'unexplained': before - actual}


def _rounded(value):
    # The production JS calculator rounds each nonnegative component first.
    return floor(value + .5)


def _progress(row, actuals):
    point = row['prediction']
    for key, name in [('small_to_big', '小转大累计完成率'), ('direct', '直接大定累计完成率')]:
        if row['metric'] not in ('gross', key):
            continue
        observed = (row.get('anchorParts') or row.get('observedParts') or {}).get(key)
        terminal = actuals.get(key)
        prior = (row.get('progress') or {}).get(key)
        # Zero cumulative counts cannot identify a usable completion denominator.
        if not (quantity(observed) and quantity(terminal) and 0 < observed <= terminal
                and quantity(prior) and 0 < prior <= 1):
            continue
        rate = observed / terminal
        point += _rounded(observed / rate) - _rounded(observed / prior)
        label = name if not row.get('intradayEstimate') else name + '（含盘中估算）'
        yield label, point


def _parameters(row, actuals):
    total = row.get('smallTotal')
    c, p = row.get('conversion'), row.get('direct_share')
    known = row.get('anchorParts') or row.get('observedParts') or {}
    small, direct = known.get('small_to_big'), known.get('direct')
    metric = row['metric']
    if not (quantity(total) and total > 0 and quantity(c) and 0 < c <= 1):
        return
    if metric != 'direct' and not quantity(small):
        return
    if metric != 'small_to_big' and not (quantity(p) and p < 1 and quantity(direct)):
        return

    def estimate(conversion, share):
        raw = total * conversion
        converted = 0 if metric == 'direct' else _rounded(max(small, raw))
        new = 0 if metric == 'small_to_big' else _rounded(max(direct, raw * share / (1 - share)))
        return converted + new

    point = row['prediction']
    if row.get('smallEstimated'):
        settled = row.get('settledSmallTotal')
        if not quantity(settled) or settled <= 0:
            return
        prior = estimate(c, p)
        total = settled
        point += estimate(c, p) - prior
        yield '小订总量', point
    converted = actuals.get('small_to_big')
    if quantity(converted) and converted <= total and (not quantity(small) or small <= converted):
        updated = converted / total
        point += estimate(updated, p) - estimate(c, p)
        yield '小订转化率', point
        c = updated
    if metric == 'small_to_big':
        return
    gross, final_direct = actuals.get('gross'), actuals.get('direct')
    if not (quantity(gross) and quantity(final_direct) and direct <= final_direct < gross):
        return
    if quantity(converted) and converted + final_direct != gross:
        return
    point += estimate(c, final_direct / gross) - estimate(c, p)
    yield '直接大定占比', point


def _origin(row):
    # Never join an archived run's inputs to another method, version or checkpoint.
    return tuple(row.get(k) for k in ('activity', 'model', 'stage', 'cutoff', 'hourEnd', 'label',
                                      'method', 'batch', 'params', 'parameterVersion', 'source'))


def _signals(row):
    """Use only fields actually observed or computed at issue time."""
    signals = []
    if quantity(row.get('observed')):
        label = '累计交车锁单' if row.get('stage') == 'steady' else '已知累计'
        signals.append(f"{label} {row['observed']:,} 台")
    if row.get('stage') == 'launch':
        if row.get('intradayEstimate'):
            parts = row.get('anchorParts') or {}
            for key, name in [('small_to_big', '小转大'), ('direct', '直接大定')]:
                if quantity(parts.get(key)):
                    signals.append(f"{name}累计含盘中估算 {parts[key]:,.0f} 台")
        if quantity(row.get('smallTotal')):
            name = '预计总小订' if row.get('smallEstimated') else '总小订'
            signals.append(f"{name} {row['smallTotal']:,} 台")
        if row['method'] == '进度法':
            progress = row.get('progress') or {}
            for key, label in [('small_to_big', '小转大进度'), ('direct', '直接大定进度')]:
                if row['metric'] in ('gross', key) and quantity(progress.get(key)):
                    signals.append(f"{label} {progress[key]:.2%}")
        if row['method'] == '参数法':
            for key, label in [('conversion', '小订转化率'), ('direct_share', '直接大定占比')]:
                if quantity(row.get(key)) and (quantity(row.get('prediction')) or (row.get('refs') or {}).get(key)):
                    signals.append(f"{label} {row[key]:.2%}")
    if quantity(row.get('ownWeight')):
        signals.append(f"本车实绩权重 {row['ownWeight']:.1%}")
    return signals


def _valid(row):
    return not row.get('mismatch') and not row.get('pending') and quantity(row.get('prediction')) and quantity(row.get('actual'))


def _activity(row):
    return row.get('activity') or row.get('model')


def _near(left, right):
    # Similarity is based on issue-time scale only, not the current final error.
    if quantity(left) and quantity(right):
        return 1 - abs(left - right) / max(left, right, 1)
    return 0


def _comparisons(rows):
    """One prior overestimate, underestimate and normal comparator per cell.

    Keep only the latest available observation per activity, preferring the
    archive over a reconstruction of the same round. The bounded pool keeps
    repeated weekly runs from becoming a quadratic scan of the entire report.
    """
    history = [r for r in rows if r.get('settled') and r.get('cutoff') and r.get('id')
               and r['cutoff'] <= r['settled'] and _valid(r)]
    history.sort(key=lambda r: (r['settled'], r['cutoff'], r.get('source') == '当日留档'))
    pool = OrderedDict()
    index = 0
    for row in sorted(rows, key=lambda r: r.get('cutoff') or ''):
        while index < len(history) and history[index]['settled'] < (row.get('cutoff') or ''):
            other = history[index]
            key = _activity(other)
            pool[key] = other
            pool.move_to_end(key)
            if len(pool) > 64:
                pool.popitem(last=False)
            index += 1
        best = {}
        for activity, other in pool.items():
            if activity == _activity(row):
                continue
            error = other['prediction'] - other['actual']
            band = '正常' if abs(error) <= other['actual'] * .10 else ('高估' if error > 0 else '低估')
            similarity = sum(_near(row.get(k), other.get(k)) for k in ('observed', 'prediction'))
            rank = (similarity, other['settled'], other['id'])
            if band not in best or rank > best[band]:
                best[band] = rank
        row['similar'] = [best[k][-1] for k in ('高估', '低估', '正常') if k in best]


def annotate(rows):
    """Decorate detail rows in place; no I/O, timestamp or mutable external state."""
    actuals = defaultdict(dict)
    cells = defaultdict(list)
    methods = {'进度法': _progress, '参数法': _parameters}
    for row in rows:
        if not row.get('mismatch') and row['stage'] == 'launch' and not row.get('pending') and quantity(row.get('actual')):
            actuals[_origin(row)][row['metric']] = row['actual']
        cells[row['stage'], row['label'], row['method'], row['metric']].append(row)
    for row in rows:
        row['signals'] = _signals(row)
        method = methods.get(row['method'])
        replacements = ()
        if (_valid(row) and method and row['stage'] == 'launch'
                and row['metric'] in ('gross', 'small_to_big', 'direct')):
            replacements = method(row, actuals[_origin(row)])
        row.update(reconcile(row.get('prediction'), None if row.get('pending') else row.get('actual'),
                             replacements))
    for group in cells.values():
        _comparisons(group)
    return rows
