"""Parameter comparisons only. Keep them out of the production scoring engine."""
from collections import defaultdict
from math import isfinite

from tune_validation import summarize, suggest

ORIGINAL = {'small': ('小订预测',), 'launch': ('进度法', '参数法'), 'steady': ('滚动平销',)}


def original(row):
    return row['method'] in ORIGINAL.get(row['stage'], ())


def segments(row):
    """Use configuration evidence, never infer a blind order from the sales curve."""
    groups = []
    if row['stage'] != 'steady' and row.get('blindFlag') is True:
        groups.append('有盲订')
    node = row.get('node')
    if node and node not in ('未知', '未维护', '未标注', '—'):
        groups.append(node)
        if node in ('年度换代', '年度改款', '改款发布'):
            groups.append('改款或换代')
    return groups


def clean(row):
    variants = {}
    for name, value in (row.get('variants') or {}).items():
        if value is not None and (type(value) not in (float, int) or not isfinite(value) or value < 0):
            raise ValueError('候选预测无效：' + name)
        variants[name] = value
    return dict(variants=variants, segments=segments(row))


def report(rows, as_of):
    """One frozen input per model, checkpoint and underlying formula; no archive mixing."""
    eligible = []
    observed = defaultdict(dict)
    for row in rows:
        if original(row) and row.get('source') != '当日留档':
            row.update(clean(row))
            eligible.append(row)
            if row.get('node') or row.get('hasPrice') is not None or row.get('blindFlag') is not None:
                info = observed[row['stage']].setdefault(row['activity'], {'price': False, 'blind': False})
                info['price'] |= bool(row.get('hasPrice'))
                info['blind'] |= type(row.get('blindFlag')) is bool
        else:
            # Alternative methods are copied from a baseline by selection.py.
            # Their reference and tuning outcomes belong only to that baseline.
            for key in ('variants', 'segments', 'node', 'hasPrice', 'blindFlag'):
                row.pop(key, None)
    support = {stage: dict(activities=len(group),
                           prices=sum(s['price'] for s in group.values()),
                           blind=sum(s['blind'] for s in group.values()))
               for stage, group in observed.items()}
    return dict(summary=summarize(eligible, as_of), support=support)


def advice(history, current, base):
    """Never include the current outcome or any future rows in a sandbox response."""
    if not current:
        return dict(reason='当前批次尚无该时点的参数回放')
    if base is None:
        return dict(reason='当前基准未出数')
    if current.get('prediction') != base:
        return dict(reason='当前预测与回放基准不一致')
    options = {key: value for key, value in current.get('variants', {}).items() if value is not None}
    if not options:
        return dict(reason='当前时点缺少可还原的候选参数')
    result = suggest(history, current)
    keys = ('segment', 'reason', 'recommended', 'n', 'trainN', 'holdoutN', 'baseWape', 'wape', 'delta')
    return dict(**{key: result.get(key) for key in keys}, options=options)
