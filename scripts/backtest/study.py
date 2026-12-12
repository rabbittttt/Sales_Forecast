"""Point-in-time replay metadata. No writes to the input edition or operational store."""
import hashlib
import json
import os
from pathlib import Path
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
STORE = ROOT / '.cache' / 'forecast-backtest'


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
    return digest([*HERE.glob('*.cjs'), HERE / 'replay.py', HERE / 'run.py',
                   *(p for p in source.glob('core/*.py') if p.name not in {'live_server.py','live_versions.py'}),
                   *source.glob('modules/*.py'),
                   *(p for p in source.glob('templates/*.js') if p.name not in {'forecast-research.js'}),
                   source / 'templates/dashboard.html'])


def version():
    return digest([HERE / 'selection.py', HERE / 'study.py'])[:12] + '-' + engine_version()[:12]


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
    for row in rows:
        if row['method'] == '择优规则' or row['actual'] is None:
            continue
        data = {key: row.get(key) for key in ('model','activity','stage','label','metric','cutoff','hourEnd',
            'day','method','baseline','basePrediction','settled','periodStart','periodEnd',
            'prediction','actual','error','status')}
        path = method_file(folder, row)
        if not path.exists():
            atomic(path, data)


def previous(signature, params, stage, cutoff, label):
    folder = training_dir(signature, params) / stage
    folder = folder / hashlib.sha256(label.encode()).hexdigest()[:16]
    for path in folder.glob('*.json'):
        row = json.loads(path.read_text(encoding='utf-8'))
        if (row['label'] == label and row['settled'] and row['settled'] < cutoff
                and row['cutoff'] < cutoff):
            yield row
