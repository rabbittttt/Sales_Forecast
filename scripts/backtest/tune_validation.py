"""Forward-only parameter checks on dated, frozen forecast scenarios."""
from __future__ import annotations

from collections import defaultdict
from math import isfinite


ALL = '全部活动'
KEYS = ('stage', 'metric', 'label', 'method')
# Same thresholds as method selection. Gains are percentage points of WAPE.
MIN_FOLD = 3
MIN_GAIN = 2


def _number(value):
    return type(value) in (int, float) and isfinite(value) and value >= 0


def _key(row):
    return tuple(row[k] for k in KEYS)


def _segments(row):
    return list(dict.fromkeys(s for s in row.get('segments', ()) if s and s != ALL))


def _closed(row, before):
    return (row.get('activity') and row.get('cutoff') and row.get('settled')
            and row['cutoff'] < before and row['settled'] < before and not row.get('pending'))


def _latest(rows):
    # One independent observation per campaign. A newer missing week must not
    # erase the latest comparable week of the same steady-stage activity.
    latest = {}
    for r in rows:
        quality = (1 + int(_number(r.get('prediction')))) if _number(r.get('actual')) else 0
        rank = (quality, r['cutoff'], r['settled'])
        previous = latest.get(r['activity'])
        if previous is None or rank > previous[0]:
            latest[r['activity']] = rank, r
    return [r for _, r in latest.values()]


def _variant(row, name):
    return (row.get('variants') or {}).get(name)


def _compare(rows, predictions):
    # Missing estimates cannot improve the denominator. Reveal the paired
    # statistics separately and let the caller reject incomplete coverage.
    pairs = [(r['actual'], r['prediction'], p) for r, p in zip(rows, predictions) if _number(p)]
    total = sum(actual for actual, _, _ in pairs)
    old = [baseline - actual for actual, baseline, _ in pairs]
    new = [pred - actual for actual, _, pred in pairs]
    before, after = sum(map(abs, old)), sum(map(abs, new))
    return dict(n=len(pairs), changedN=sum(a != b for a, b in zip(new, old)),
                wins=sum(abs(a) < abs(b) for a, b in zip(new, old)),
                losses=sum(abs(a) > abs(b) for a, b in zip(new, old)),
                baseWape=100 * before / total if total else None,
                wape=100 * after / total if total else None,
                delta=100 * (after - before) / total if total else None,
                baseBias=sum(old) if pairs else None, bias=sum(new) if pairs else None)


def _passes(stats):
    return (stats['changedN'] > 0 and stats['delta'] is not None and stats['delta'] <= -MIN_GAIN
            and 2 * stats['wins'] > stats['n'])


def _comparisons(common, train, test):
    """Descriptions only. An option present solely in the holdout cannot be selected."""
    items = []
    names = sorted({name for r in common for name in r.get('variants') or {} if name})
    for name in names:
        item = dict(candidate=name)
        for prefix, sample in (('', common), ('train', train), ('holdout', test)):
            stats = _compare(sample, [_variant(r, name) for r in sample])
            paired = stats.pop('n')
            stats.update(n=len(sample), paired=paired, coverage=100*paired/len(sample) if sample else None)
            for field, value in stats.items():
                key = prefix + field[0].upper() + field[1:] if prefix else field
                item[key] = value
        items.append(item)
    return items


def _fit(rows, key, segment, *, describe=False):
    unique = _latest(rows)
    known = [r for r in unique if _number(r.get('actual'))]
    common = [r for r in known if _number(r.get('prediction'))]
    n = len(common)
    out = dict(zip(KEYS, key))
    out.update(segment=segment, n=n, total=len(unique), missing=len(unique)-len(known),
               noForecast=len(known)-n, zero=sum(r['actual'] == 0 for r in known),
               coverage=100*n/len(known) if known else None,
               trainN=0, holdoutN=0, holdoutPaired=0, trainBaseWape=None, trainWape=None,
               trainDelta=None, baseWape=None, wape=None, delta=None, wins=0, losses=0,
               baseBias=None, bias=None, candidate='', recommended='', reason='可比活动不足')
    train, test = common, []
    if n >= 2 * MIN_FOLD:
        common.sort(key=lambda r: r['settled'])
        boundary = common[-MIN_FOLD]['settled']
        test = [r for r in common if r['settled'] >= boundary]
        first = min(r['cutoff'] for r in test)
        train = [r for r in common if r['settled'] < first and r['settled'] < boundary]
    out.update(trainN=len(train), holdoutN=len(test))
    if describe:
        out['comparisons'] = _comparisons(common, train, test)
    if not test:
        return out
    if len(train) < MIN_FOLD:
        return dict(out, reason='独立留出不足')
    if not sum(r['actual'] for r in train):
        return dict(out, reason='训练实绩总量为零')

    # The holdout does not even enter the list of candidate names. Break
    # training ties by wins, then a deterministic name, never by holdout gain.
    scores = {}
    for name in train[0].get('variants') or {}:
        predictions = [_variant(r, name) for r in train]
        if name and all(_number(p) for p in predictions):
            scores[name] = _compare(train, predictions)
    if not scores:
        return dict(out, reason='无完整覆盖训练样本的候选参数')
    best = min(scores, key=lambda k: (scores[k]['wape'], -scores[k]['wins'], k))
    fit = scores[best]
    check = _compare(test, [_variant(r, best) for r in test])
    out.update(candidate=best, trainBaseWape=fit['baseWape'], trainWape=fit['wape'],
               trainDelta=fit['delta'], holdoutPaired=check['n'])
    out.update({k: v for k, v in check.items() if k != 'n'})
    if not _passes(fit):
        return dict(out, reason='训练改善不足')
    if out['holdoutPaired'] != len(test):
        return dict(out, reason='留出出数覆盖下降')
    if out['delta'] is None:
        return dict(out, reason='留出实绩总量为零')
    if not _passes(check):
        return dict(out, reason='留出改善不稳定')
    return dict(out, recommended=best, reason='训练和留出均改善')


def _suggest(prior, current, segments):
    key = _key(current)
    prefix = ''
    for segment in [*segments, ALL]:
        group = prior if segment == ALL else (r for r in prior if segment in _segments(r))
        out = _fit(group, key, segment)
        if segment == ALL or min(out['trainN'], out['holdoutN']) >= MIN_FOLD:
            break
        prefix = '细分样本不足，'
    if not _number(current.get('prediction')):
        out.update(recommended='', reason='当前基准未出数')
    elif out['recommended'] and not _number(_variant(current, out['recommended'])):
        out.update(recommended='', reason='本次候选未出数')
    out['reason'] = prefix + out['reason']
    return out


def suggest(history, current):
    """Use the first supported segment in configuration order, then overall."""
    key = _key(current)
    prior = [r for r in history if _key(r) == key and r['activity'] != current['activity']
             and _closed(r, current['cutoff'])]
    return _suggest(prior, current, _segments(current))


def summarize(rows, as_of):
    """Holdout estimates and actual rolling performance use separate columns."""
    groups = defaultdict(list)
    for r in rows:
        if _closed(r, as_of):
            groups[_key(r)].append(r)
    results = []
    for key, history in sorted(groups.items()):
        cells = {ALL: history}
        for r in history:
            for segment in _segments(r):
                cells.setdefault(segment, []).append(r)
        # Replay the exact policy used by the sandbox, including its predefined
        # segment priority. An activity can appear in more than one summary.
        decisions = {}
        for segment, group in cells.items():
            out = _fit(group, key, segment, describe=True)
            cases = [r for r in _latest(group) if _number(r.get('actual')) and _number(r.get('prediction'))]
            forecasts, switches = [], 0
            for case in cases:
                if id(case) not in decisions:
                    decisions[id(case)] = suggest(history, case)['recommended']
                chosen = decisions[id(case)]
                forecasts.append(_variant(case, chosen) if chosen else case['prediction'])
                switches += bool(chosen)
            forward = _compare(cases, forecasts)
            out.update(forwardSwitches=switches)
            out.update({'forward'+k[0].upper()+k[1:]: v for k, v in forward.items()})
            results.append(out)
    return results
