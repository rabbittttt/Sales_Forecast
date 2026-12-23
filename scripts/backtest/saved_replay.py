"""Validate a saved trial against a published report, never against live order data."""
from datetime import date, datetime
import json
from mmap import mmap, ACCESS_READ
from pathlib import Path
import re
import subprocess

from backtest_runtime import REPORT, browser_runtime
from report import DATA_TAG
import lab_engine
import study


def _rows(file):
    """Decode one compact row at a time. Archived reports and curve data stay out."""
    decode = json.JSONDecoder().raw_decode
    text = ''
    offset = 0
    while block := file.read(65536):
        text = text[offset:] + block
        offset = 0
        while offset < len(text):
            if text[offset] in ' ,\t\n\r':
                offset += 1
                continue
            if text[offset] == ']':
                return
            try:
                row, offset = decode(text, offset)
            except json.JSONDecodeError:
                break  # A row may span the next block.
            if not isinstance(row, dict):
                raise ValueError('回测记录格式异常')
            yield row
    raise ValueError('回测明细不完整')


def _read(directory, stage, plan):
    """Only open the generated, compact online report in the private batch directory."""
    path = directory / 'online.html'
    if (directory.parent != REPORT.parent / '批次' or path.resolve() != path
            or not re.fullmatch(r'\d{8}-\d{6}-[0-9a-f]{8}', directory.name)):
        raise ValueError('回测批次目录无效')
    names = set()
    records = {}
    version = study.version()
    with path.open(encoding='utf-8') as file:
        with mmap(file.fileno(), 0, access=ACCESS_READ) as page:
            tag = DATA_TAG.encode()
            index = page.find(tag)
            start = index + len(tag)
            end = page.find(b'</script>', start)
            # report.compact_data writes the input index first, then rows and archived.
            marker = re.compile(rb'"rows"\s*:\s*\[').search(page, start, end)
            if index < 0 or end < 0 or not marker:
                raise ValueError('未找到完整的回测报告')
            header = json.loads(page[start:marker.end()] + b']}')
        file.seek(marker.end())
        for row in _rows(file):
            if row.get('params') != version:
                raise ValueError('回测报告与当前算法或权重版本不一致，请更新报告')
            if row['stage'] != stage:
                continue
            names.add(row['model'])
            if plan and all(row[key] == plan[key] for key in ('metric', 'method', 'label')):
                records[row['activity']] = row
    return sorted(names), list(records.values()), header, version


def _matches(row, scope, *, future=False):
    """Mirror portfolio.js. Only the brand carries over to newly opened activities."""
    if scope.get('brand'):
        if 'brand' in row:
            brand = (row['brand'] or '').strip()
        else:
            # Older reports use the same model-name fallback as report.refresh_view.
            from modules.sales_forecast import _brand
            brand = _brand(row['model'])
        if (brand or '未知品牌') != scope['brand']:
            return False
    if future:
        return True
    if scope.get('year'):
        stamp = row.get('periodStart' if row['stage'] == 'steady' else 'start') or ''
        year = stamp[:4] if re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', stamp) else '未知年度'
        if year != scope['year']:
            return False
    return not scope.get('model') or scope['model'] == row['model']


def known_activities(directory: Path, stage: str, plan=None) -> list[str]:
    # An activity ID embeds its start date. A schedule correction must not turn
    # a model already observed at save time into a new out-of-sample activity.
    if plan is not None and plan.get('stage') != stage:
        raise ValueError('保存的方案阶段不一致')
    names, rows, _, _ = _read(directory, stage, plan)
    if plan and not any(_matches(row, plan.get('scope', {})) for row in rows):
        raise ValueError('本批次缺少所选范围、目标、方法及起报时点的回放')
    return names


def _predict(directory, header, rows, plan):
    raw = header.get('inputs') or {}
    size = header.get('chunkSize')
    if not raw.get('points') or not isinstance(size, int) or size <= 0:
        raise ValueError('回测批次缺少可还原的方案输入')
    fields = ('stage', 'activity', 'model', 'asOf', 'cutoff', 'hourEnd', 'preOpen')
    points = [{k: row[k] for k in fields if k in row} for row in rows]
    keys = {p['cutoff'] + ('@' + str(p['hourEnd']) if p.get('hourEnd') is not None else '') for p in points}
    inputs = {key: raw['points'].get(key) for key in keys}
    if not all(type(index) is int and index >= 0 for index in inputs.values()):
        raise ValueError('缺少所选时点的回放输入')
    task = dict(calculator=lab_engine.bundle(), directory=str(directory), chunkSize=size, inputs=inputs,
                points=points, config=plan['config'], metric=plan['method'] + '/' + plan['metric'])
    node, env = browser_runtime()
    try:
        result = subprocess.run([node, str(Path(__file__).with_suffix('.js'))],
                                input=study.json_text(task), encoding='utf-8', env=env,
                                stdout=subprocess.PIPE, check=True, timeout=900)
        values = json.loads(result.stdout)
    except (subprocess.SubprocessError, json.JSONDecodeError) as exc:
        raise RuntimeError('已保存方案回放失败，请检查回测批次及浏览器环境') from exc
    if (not isinstance(values, list) or len(values) != len(rows)
            or any(v is not None and not _quantity(v) for v in values)):
        raise ValueError('已保存方案回放结果不完整')
    return values


def _quantity(value):
    return type(value) in (int, float) and 0 <= value <= 2**53 - 1 and int(value) == value


def _eligible(row):
    return (not row.get('pending') and not row.get('skip') and not row.get('mismatch')
            and _quantity(row.get('actual')) and _quantity(row.get('baseline'))
            and row['baseline'] == row.get('prediction'))


def _stats(rows, predictions):
    count = pending = total = base_error = error = base_bias = bias = wins = ties = losses = 0
    for row in rows:
        if row.get('pending'):
            pending += 1
            continue
        trial = predictions.get(row['activity'])
        if trial is None:
            continue
        actual = row['actual']
        a, b = row['baseline'] - actual, trial - actual
        total += actual
        count += 1
        base_error += abs(a)
        error += abs(b)
        base_bias += a
        bias += b
        wins += abs(a) > abs(b)
        ties += abs(a) == abs(b)
        losses += abs(a) < abs(b)

    def accuracy(absolute):
        if not total:
            return None
        return (max(0, total - absolute) * 1000 + total // 2) // total / 10

    return dict(count=count, total=total, base=accuracy(base_error), accuracy=accuracy(error),
                baseBias=base_bias if count else None, bias=bias if count else None,
                wins=wins, ties=ties, losses=losses, missing=len(rows)-pending-count, pending=pending)


def evaluate(directory: Path, plan: dict) -> dict:
    saved_on = datetime.fromisoformat(plan['createdAt']).date()
    known = set(plan.get('knownActivities', ()))
    _, rows, header, version = _read(directory, plan['stage'], plan)
    scope = plan.get('scope', {})
    historical = [r for r in rows if _matches(r, scope)]
    future = []
    for row in rows:
        if row['model'] in known or row['activity'] in known or not _matches(row, scope, future=True):
            continue
        try:
            opened = date.fromisoformat(row.get('start') or '')
        except ValueError:
            continue
        if opened > saved_on:
            future.append(row)
    # Filter forecast targets only. Leave the frozen reference pool intact and
    # replay each activity just once even if both summaries include it.
    selected = {r['activity'] for r in historical + future}
    sample = [r for r in rows if r['activity'] in selected and _eligible(r)]
    values = _predict(directory, header, sample, plan) if sample else []
    if study.version() != version:
        raise ValueError('已保存方案回放期间算法或权重发生变化，请更新报告')
    predictions = {r['activity']: value for r, value in zip(sample, values, strict=True)}
    return dict(all=_stats(historical, predictions), future=_stats(future, predictions))
