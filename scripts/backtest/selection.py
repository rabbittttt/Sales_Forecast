"""Observed inputs and common-sample errors for the existing forecast methods."""
from __future__ import annotations

from collections import defaultdict

from core.model_identity import has_reservation, usable_attribute
from modules.sales_forecast import _brand
from replay import DAY, as_date, quantity
from study import ORIGINAL


def original(row):
    return row['method'] in ORIGINAL.get(row['stage'], ())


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
        if row['stage'] == 'launch':
            first, _, _ = edition.elapsed_hour(model, start, 1, '首销')
            if first is None:
                return None
            points = edition.launch_hours.get((model, start, row['metric']), {})
            return _complete(points.get(h) for h in range(first, row['hourEnd'] + 1))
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


def relative_week(start, origin):
    # Opening day through Sunday is W1, even when it is a partial week.
    return 1 + ((origin - start).days + start.weekday()) // 7


def enrich(edition, rows):
    """Return new records. Missing outcomes must not prevent computing a point forecast."""
    starts = defaultdict(list)
    brands = {}
    parent_brands = defaultdict(set)
    for model, record in edition.masters.items():
        parent = record.get('primary_generation') or model
        starts[parent].append(as_date(record.get('平销开始')))
        configured = usable_attribute(record.get('品牌'), '')
        brands[model] = configured or _brand(model) or _brand(parent)
        if configured:
            parent_brands[parent].add(configured)
    results = []
    groups = defaultdict(list)
    for row in rows:
        if original(row):
            groups[_cell(row), _origin(row)].append(row)
    for raw in groups.values():
        row = raw[0]
        stage, model, cutoff = row['stage'], row['model'], as_date(row['cutoff'])
        if stage == 'steady':
            start = max(starts[model]) if starts[model] and all(starts[model]) else None
            end = as_date(row['periodEnd'])
            observed = edition.steady_actual(model, start, cutoff) if start and start <= cutoff else None
            # A primary generation can have multiple launch editions. Do not
            # assign the whole generation to one of two conflicting brands.
            choices = parent_brands[model] or {_brand(model)}
            brand = next(iter(choices)) if len(choices) == 1 else ''
        else:
            master = edition.masters.get(model, {})
            start = as_date(master.get(PREFIX[stage] + '开始'))
            end = as_date(master.get(PREFIX[stage] + '结束'))
            brand = brands.get(model) or _brand(model)
            observed = None
            if not row.get('preOpen') and start and start + (row['day'] - 1) * DAY == cutoff and end and cutoff < end:
                if row['metric'] != 'small_to_big' or has_reservation(master) is not False:
                    observed = _observed(edition, row, model, start)
        metadata = dict(activity=row.get('activity') or f"{stage}|{model}|{start or ''}",
                        settled=end.isoformat() if end else None, pending=bool(end and end >= edition.as_of),
                        observed=observed, brand=brand)
        if stage == 'steady' and start and row.get('asOf'):
            metadata['week'] = relative_week(start, as_date(row['asOf']))
            metadata['label'] = f"W{metadata['week']}"
        results.extend(dict(r, **metadata) for r in raw)
    return results


def _groups(rows):
    out = defaultdict(dict)
    for row in rows:
        if not original(row):
            continue
        key = _origin(row)
        out[_cell(row)].setdefault(key, {})[row['method']] = row
    return out


def _error(row):
    return row['prediction'] - row['actual']


def _wape(rows):
    denominator = sum(r['actual'] for r in rows)
    return 100 * sum(abs(_error(r)) for r in rows) / denominator if denominator else None


def _valid(row):
    return (row and not row.get('mismatch') and not row.get('pending') and quantity(row.get('actual'))
            and quantity(row.get('prediction')))


def summarize(rows):
    """Compare only common, settled targets. Coverage includes unissued forecasts."""
    output = []
    for (stage, label, metric), origins in _groups(rows).items():
        methods = sorted({m for group in origins.values() for m in group})
        groups = list(origins.values())
        common = [g for g in groups if all(_valid(g.get(m)) for m in methods)]
        for method in methods:
            sample = [g[method] for g in common]
            n = len(sample)
            worst = max(sample, key=lambda r: abs(_error(r)), default=None)
            wape = _wape(sample)
            valid = sum(1 for g in groups if _valid(g.get(method)))
            targets = [next(iter(g.values())) for g in groups]
            pending = sum(bool(r.get('pending')) for r in targets)
            observed = [r['actual'] for r in targets if not r.get('pending') and quantity(r.get('actual'))]
            output.append(dict(
                stage=stage, label=label, metric=metric, method=method,
                total=len(groups), valid=valid, pending=pending, missing=len(groups) - len(observed) - pending,
                zero=observed.count(0), noForecast=len(observed) - valid,
                coverage=100 * valid / len(observed) if observed else None,
                n=n, activities=len({r.get('activity') or r['model'] for r in sample}),
                mae=sum(abs(_error(r)) for r in sample) / n if n else None, wape=wape,
                bias=sum(_error(r) for r in sample) if n else None,
                worst=f"{worst['model']} · {worst['cutoff']}" if worst else None,
                worstError=_error(worst) if worst else None))
    return output
