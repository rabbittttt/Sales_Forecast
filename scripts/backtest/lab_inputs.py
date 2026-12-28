"""Frozen replay inputs for the offline comparison view. Never expose truth to the calculator."""
from base64 import b64encode
from datetime import date
import gzip
from hashlib import sha256
import json
from pathlib import Path
from threading import Lock

import study
from replay import DAY, LAUNCH_DAILY


def snapshot_key(cutoff, hour):
    return cutoff + ('@' + str(hour) if hour is not None else '')


def visible_input(edition, cutoff, hour):
    data = edition.payload(cutoff, hour)
    # Only aliases originate from a set. Keep all reference lists in original order.
    if data and data.get('model_aliases'):
        return {**data, 'model_aliases': dict(sorted(data['model_aliases'].items()))}
    return data


class InputPool:
    """Intern each visible snapshot as replay produces it, without retaining raw payloads."""
    def __init__(self):
        self.lock = Lock()
        self.pool = []
        self.seen = {}
        self.snapshots = {}

    def _intern(self, value):
        raw = study.json_text(value).encode()
        digest = sha256(raw).digest()
        if digest not in self.seen:
            self.seen[digest] = len(self.pool)
            self.pool.append(b64encode(gzip.compress(raw, compresslevel=3, mtime=0)).decode())
        return self.seen[digest]

    def add(self, stamp, hour, data):
        with self.lock:
            self.snapshots[snapshot_key(stamp, hour)] = {
                name: [self._intern(item) for item in items] if isinstance(items, list) else self._intern(items)
                for name, items in (data or {}).items() if name != 'target'
            }


def fingerprints(inputs):
    """Stable across editions and pool renumbering. Preserve reference list order."""
    hashes = [sha256(blob.encode('ascii')).hexdigest() for blob in inputs['pool']]
    result = {}
    for label, snapshot in inputs['points'].items():
        values = {k: [hashes[i] for i in v] if isinstance(v, list) else hashes[v] for k, v in snapshot.items()}
        result[label] = sha256(study.json_text(values).encode()).hexdigest()
    return result


def build(edition, rows, inputs=None):
    """Share identical objects, preserving the candidate order and the mask at each cutoff."""
    points = sorted({snapshot_key(r['cutoff'], r.get('hourEnd')) for r in rows if not r.get('skip')})
    version = study.digest([Path(__file__)])
    engine = study.engine_version(edition.weight_settings)
    identity = [version, engine, edition.signature, edition.source_sha256, points]
    key = sha256(study.json_text(identity).encode()).hexdigest()
    path = study.STORE / 'comparison' / (key + '.json')
    if path.is_file():
        try:
            result = json.loads(path.read_bytes())
            if result['key'] == key and list(result['points']) == points and result['pool']:
                return result
        except (ValueError, TypeError, KeyError, OSError):
            pass
    inputs = inputs or InputPool()
    missing = [label for label in points if label not in inputs.snapshots]
    print(f'方案输入共 {len(points)} 个截点，复用回放输入 {len(points) - len(missing)} 个，补算 {len(missing)} 个', flush=True)
    for i, label in enumerate(missing, 1):
        stamp, _, hour = label.partition('@')
        hour = int(hour) if hour else None
        payload = visible_input(edition, date.fromisoformat(stamp), hour)
        inputs.add(stamp, hour, payload)
        if i % 100 == 0 or i == len(missing):
            print(f'方案输入已计算 {i}/{len(missing)} 个数据截点', flush=True)
    result = dict(key=key, pool=inputs.pool, points={k: inputs.snapshots[k] for k in points})
    if inputs.pool:
        study.atomic(path, result)
    return result


def actual_curves(edition, rows):
    curves = {}
    for row in rows:
        if row['stage'] == 'steady' or row['activity'] in curves:
            continue
        metrics = ('small_orders',) if row['stage'] == 'small' else LAUNCH_DAILY
        start = date.fromisoformat(row['start'])
        end = min(date.fromisoformat(row['end']), edition.as_of - DAY)
        curves[row['activity']] = {
            metric: [edition.terminal_days.get((row['model'], metric), {}).get(start + DAY * n)
                     for n in range((end - start).days + 1)] for metric in metrics
        }
    return curves
