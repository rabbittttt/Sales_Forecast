"""Point-in-time replay metadata. No writes to the input edition or operational store."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import tempfile
import time

from backtest_runtime import CACHE

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
STORE = CACHE
ORIGINAL = {'small': ('小订预测',), 'launch': ('进度法', '参数法'), 'steady': ('滚动平销',)}


@contextmanager
def timed(step):
    start = time.perf_counter()
    try:
        yield
    finally:
        print(f'回测耗时 | {step}={time.perf_counter() - start:.1f}秒', flush=True)


def digest(files):
    h = hashlib.sha256()
    for path in sorted(files):
        if path.is_file():
            h.update(path.name.encode())
            h.update(path.read_bytes())
    return h.hexdigest()


def engine_version(weight_settings=None):
    if weight_settings is None:
        from core.score_weights import read_weights
        weight_settings = read_weights()
    source = ROOT / 'scripts' / 'generate_html'
    # Report decoration is not a model input. The workspace, replay and all
    # executable scoring templates, including defaults, define one method set.
    code = digest([*HERE.glob('*.cjs'), HERE / 'replay.py', HERE / 'run.py',
                   *(p for p in source.glob('core/*.py') if p.name not in {'live_server.py','live_versions.py','release.py'}),
                   *source.glob('modules/*.py'),
                   *(p for p in source.glob('templates/*.js') if p.name not in {'forecast-research.js', 'forecast-live.js'}),
                   source / 'templates/dashboard.html'])
    return hashlib.sha256((code + json.dumps(weight_settings, sort_keys=True)).encode()).hexdigest()


def version(weight_settings=None):
    analysis = ('lab_inputs.py', 'lab_engine.py', 'lab_replay.js', 'selection.py', 'study.py',
                'intervals.py', 'attribution.py', 'records.py', 'archive.js', 'verify.js')
    return digest([HERE / name for name in analysis])[:12] + '-' + engine_version(weight_settings)[:12]


def json_text(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':'))


def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', encoding='utf-8', delete=False) as handle:
        handle.write(json_text(value))
    os.replace(handle.name, path)


def row_key(row):
    return tuple(row.get(key, '') for key in ('activity', 'stage', 'model', 'label', 'cutoff',
                                               'method', 'metric', 'periodStart', 'periodEnd'))


def batch_marker(signature):
    return STORE / 'training' / hashlib.sha256(str(signature).encode()).hexdigest() / 'test-data.json'


def mark_test_batch(signature):
    if os.getenv('FORECAST_BACKTEST_TEST_DATA') == '1':
        atomic(batch_marker(signature), {'test': True})


def test_batch(signature):
    return batch_marker(signature).is_file()
