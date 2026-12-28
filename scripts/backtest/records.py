"""Retain published inputs once and replay archived default workspaces separately."""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime
import base64
import gzip
import hashlib
import json
import logging
from pathlib import Path
import re
import subprocess
import tempfile

import study
from backtest_runtime import browser_runtime
from core.data_paths import dynamic_output_directory, orders_input_directory
from replay import quantity

LOGGER = logging.getLogger(__name__)
READER = Path(__file__).with_name('archive.js')


def fingerprint(*fields):
    return hashlib.sha256(study.json_text(fields).encode()).hexdigest()


def assign_ids(rows):
    for r in rows:
        r['id'] = fingerprint(r['source'],r['batch'],r['params'],study.row_key(r))[:20]


def metadata(page):
    tag = re.search(rb'window\.DASHBOARD_DATA_B64="([^"]+)";',page)
    if not tag:
        raise ValueError('未识别的留档页面')
    config=json.loads(gzip.decompress(base64.b64decode(tag[1])))
    stamp=str(config['meta']['generated_at'])
    date.fromisoformat(stamp[:10])
    return stamp


def preserve(slices, day, page, signature, params):
    # daily-slices rolls forward within the day. Preserve the original rendered
    # inputs for a changed batch, never a user's local draft or a sandbox page.
    day=date.fromisoformat(day).isoformat()
    path=slices.parent/'forecast-inputs'/day/(fingerprint(signature,params)+'.html.gz')
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as temp:
            temp.write(gzip.compress(page,compresslevel=2,mtime=0))
        Path(temp.name).replace(path)
    return path


def archive_folder():
    orders=orders_input_directory().resolve()
    key=hashlib.sha256(f'{orders}|{orders}'.encode()).hexdigest()[:16]
    return dynamic_output_directory()/key


def snapshots(root, day, through=None):
    retained=root/'forecast-inputs'/day
    seen=set()
    # Current day-end page duplicates the last retained batch. For days
    # predating retention, use the original daily slice on its own.
    # Retained batches are append-only. A newer retention must not hide an older daily slice.
    cutoff = datetime.fromisoformat(through).timestamp() if through else None

    def available(path):
        try:
            return (not path.is_symlink() and path.is_file()
                    and (cutoff is None or path.stat().st_mtime <= cutoff))
        except OSError:
            return False

    files = sorted(p for p in retained.glob('*.html.gz') if available(p))
    daily = root/'daily-slices'/(day+'.html')
    if not files and available(daily):
        files.append(daily)
    for file in files:
        try:
            content = file.read_bytes()
            if not available(file):
                continue
            page = gzip.decompress(content) if file.suffix=='.gz' else content
            stamp=metadata(page)
            batch=hashlib.sha256(page).hexdigest()
            if stamp[:10]!=day or batch in seen:
                continue
            seen.add(batch)
            yield file,page,stamp,batch
        except (KeyError,ValueError,OSError):
            LOGGER.warning('无法还原当日留档 %s',day)


def extract(path,page,batch,cases):
    cache=study.STORE/'archive'/fingerprint(batch,study.digest([READER]))
    todo=[]
    for c in cases:
        key=fingerprint(c)
        record=cache/(key+'.json')
        if record.exists():
            yield c,json.loads(record.read_text(encoding='utf-8'))
        else:
            todo.append((record,c))
    if not todo:
        return
    node, env = browser_runtime()
    proc=subprocess.run([node,str(READER)],env=env,input=study.json_text(dict(
        html=base64.b64encode(page).decode(),cases=[c for _,c in todo])),
        capture_output=True,encoding='utf-8',timeout=60+len(todo)*40)
    if proc.returncode:
        LOGGER.warning('当日留档未能复现 %s，仍保留独立回算结果',path.name)
        return
    for (record,c),result in zip(todo,json.loads(proc.stdout),strict=True):
        if result:
            study.atomic(record,result)
            yield c,result


def archived_rows(rows, root=None, *, through=None):
    """Outcomes are matched only after computing each archived prediction."""
    root=root or archive_folder()
    groups=defaultdict(dict)
    original={'小订预测','进度法','参数法','滚动平销'}
    for row in rows:
        if row['method'] not in original or row.get('hourEnd') is not None or row.get('hourBasis'):
            continue
        # A Monday steady forecast belongs to the new week, not Sunday.
        day=row['asOf'] if row['stage']=='steady' else row['cutoff']
        groups[day].setdefault(row['activity'],[]).append(row)
    result=[]
    for day,by_activity in groups.items():
        for path,page,stamp,batch in snapshots(root, day, through):
            cases=[]
            for activity,group in by_activity.items():
                first=group[0]
                cases.append(dict(activity=activity,stage=first['stage'],model=first['model'],
                    windows={r['metric']:[r['periodStart'],r['periodEnd']] for r in group}))
            for case,values in extract(path,page,batch,cases):
                predictions={(v['method'],v['metric']):v for v in values}
                for original_row in by_activity[case['activity']]:
                    r=original_row
                    v=predictions.get((r['method'],r['metric']))
                    if not v or not quantity(v.get('prediction')):
                        continue
                    actual=r['actual']
                    error=v['prediction']-actual if quantity(actual) else None
                    entry={k:r.get(k) for k in ('activity','stage','model','label','day','metric','cutoff','settled',
                          'periodStart','periodEnd','pending','actual','asOf','brand','start')}
                    # A saved page has a publication clock, not a verified close.
                    label = r['label'].removesuffix(' 收盘')
                    entry.update(label=label+' 留档', asOf=day, cutoff=day)
                    entry.update(v,error=error,source='当日留档',stamp=stamp,
                                 batch=batch,params='留档脚本-'+batch[:12],status='可评分' if error is not None else '缺实绩',
                                 reason='留档发布时默认值，非人工报数或收盘重算')
                    result.append(entry)
    return result
