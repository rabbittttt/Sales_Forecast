"""Point-in-time replay metadata. No writes to the input edition or operational store."""
import hashlib
import json
import os
from pathlib import Path
import tempfile

from backtest_runtime import CACHE

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
STORE = CACHE


def digest(files):
    h = hashlib.sha256()
    for path in sorted(files):
        if path.is_file():
            h.update(path.name.encode())
            h.update(path.read_bytes())
    return h.hexdigest()


def engine_version():
    source = ROOT / 'scripts' / 'generate_html'
    # Report decoration is not a model input. The workspace, replay and all
    # executable scoring templates, including defaults, define one method set.
    return digest([*HERE.glob('*.cjs'), *HERE.glob('tune_*.js'), HERE / 'replay.py', HERE / 'run.py',
                   *(p for p in source.glob('core/*.py') if p.name not in {'live_server.py','live_versions.py','release.py'}),
                   *source.glob('modules/*.py'),
                   *(p for p in source.glob('templates/*.js') if p.name not in {'forecast-research.js', 'forecast-live.js'}),
                   source / 'templates/dashboard.html'])


def version():
    analysis = ('lab_inputs.py', 'lab_engine.py', 'lab_replay.js', 'selection.py', 'tune_validation.py', 'tuning.py', 'study.py',
                'intervals.py', 'attribution.py', 'records.py', 'archive.js')
    return digest([HERE / name for name in analysis])[:12] + '-' + engine_version()[:12]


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


def training_dir(signature, params):
    return STORE / 'training' / hashlib.sha256(str(signature).encode()).hexdigest() / params


def method_file(folder, row):
    label = hashlib.sha256(row['label'].encode()).hexdigest()[:16]
    return folder / row['stage'] / label / (hashlib.sha256(json_text(row_key(row)).encode()).hexdigest()+'.json')


def remember(rows, signature, params):
    # One immutable set of alternatives per point, even across partial CLI runs.
    folder = training_dir(signature, params)
    if os.getenv('FORECAST_BACKTEST_TEST_DATA') == '1':
        atomic(folder.parent / 'test-data.json', {'test': True})
    from tuning import original, clean
    for row in rows:
        if not original(row) or (row['actual'] is None and not row.get('variants')):
            continue
        data = {key: row.get(key) for key in ('model','activity','stage','label','metric','cutoff','hourEnd',
            'day','method','settled','periodStart','periodEnd',
            'prediction','actual','error','status')}
        data.update(clean(row))
        path = method_file(folder, row)
        if not path.exists():
            atomic(path, data)


def previous(signature, params, stage, cutoff, label):
    folder = training_dir(signature, params) / stage
    folder = folder / hashlib.sha256(label.encode()).hexdigest()[:16]
    for path in folder.glob('*.json'):
        row = json.loads(path.read_text(encoding='utf-8'))
        if (row['actual'] is not None and row['label'] == label and row['settled'] and row['settled'] < cutoff
                and row['cutoff'] < cutoff):
            yield row


def parameter_point(signature, params, point):
    # Same replay as the candidates in the report. A new batch or a changed
    # engine cannot silently inherit yesterday's variants.
    path = method_file(training_dir(signature, params), point)
    if not path.is_file():
        return None
    row = json.loads(path.read_text(encoding='utf-8'))
    if row_key(row) != row_key(point):
        return None
    return {k: row[k] for k in ('stage','label','metric','method','activity','cutoff',
                                'prediction','segments','variants') if k in row}


def test_batch(signature):
    return (training_dir(signature, 'any').parent / 'test-data.json').is_file()
