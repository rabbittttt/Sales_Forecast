"""Frozen replay inputs for the offline comparison view. Never expose truth to the calculator."""
from base64 import b64encode
from datetime import date
import gzip
from hashlib import sha256
import json
from pathlib import Path

import study
from replay import DAY


def snapshot_key(cutoff, hour):
    return cutoff + ('@' + str(hour) if hour is not None else '')


def build(edition, rows):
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
    pool, seen = [], {}

    def intern(value):
        raw = study.json_text(value).encode()
        digest = sha256(raw).digest()
        if digest not in seen:
            seen[digest] = len(pool)
            pool.append(b64encode(gzip.compress(raw, compresslevel=3, mtime=0)).decode())
        return seen[digest]

    snapshots = {}
    for i, label in enumerate(points, 1):
        stamp, _, hour = label.partition('@')
        payload = edition.payload(date.fromisoformat(stamp), int(hour) if hour else None)
        snapshots[label] = {
            name: [intern(item) for item in items] if isinstance(items, list) else intern(items)
            for name, items in (payload or {}).items() if name != 'target'
        }
        if i % 100 == 0 or i == len(points):
            print(f'方案输入已计算 {i}/{len(points)} 个数据截点', flush=True)
    result = dict(key=key, pool=pool, points=snapshots)
    if pool:
        study.atomic(path, result)
    return result


def actual_curves(edition, rows):
    curves = {}
    for row in rows:
        if row['stage'] == 'steady' or row['activity'] in curves:
            continue
        metrics = ('small_orders',) if row['stage'] == 'small' else ('small_to_big', 'direct', 'gross')
        start = date.fromisoformat(row['start'])
        end = min(date.fromisoformat(row['end']), edition.as_of - DAY)
        curves[row['activity']] = {
            metric: [edition.terminal_days.get((row['model'], metric), {}).get(start + DAY * n)
                     for n in range((end - start).days + 1)] for metric in metrics
        }
    return curves
