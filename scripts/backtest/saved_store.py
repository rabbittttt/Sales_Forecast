"""Private research plans. Only immutable plan definitions and batch summaries persist."""
from contextlib import closing, contextmanager
from datetime import datetime
from hashlib import sha256
import json
import logging
import math
from pathlib import Path
import re
import sqlite3
import threading
from uuid import uuid4

from core.data_paths import assert_output_is_private
from core.score_weights import FIELDS
from report import STAGE, METRIC
from study import ORIGINAL


LOGGER = logging.getLogger(__name__)
RULES = {'launch': ('previousLaunch', 'fixedEarly', 'levels', 'adaptive'), 'small': ('previous',)}
SCHEMA = """
CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, created TEXT NOT NULL,
    definition TEXT NOT NULL, UNIQUE(owner,name)
);
CREATE TABLE IF NOT EXISTS validations (
    plan TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
    batch TEXT NOT NULL, revision TEXT NOT NULL, cutoff TEXT NOT NULL, validated TEXT NOT NULL,
    result TEXT, error TEXT NOT NULL, PRIMARY KEY(plan,batch)
);
"""


def _bounded(v, low, high):
    return type(v) in (int, float) and low <= v <= high and math.isfinite(v)


def validate_config(stage, config):
    bounds = {'main': (0, 100)}
    if stage == 'small':
        bounds['cumulative'] = (0, 100)
    if stage == 'steady':
        bounds.update(blendWeeks=(1, 13), trend=(0, 100))
    if not isinstance(config, dict) or config.keys() - bounds.keys() - {'scores', 'calendar', 'scoring'}:
        raise ValueError('方案参数不正确')
    for field, limits in bounds.items():
        if field in config and (not _bounded(config[field], *limits) or int(config[field]) != config[field]):
            raise ValueError('方案参数超出范围')
    if 'scoring' in config and config['scoring'] not in RULES.get(stage, ()):
        raise ValueError('评分规则不适用')
    if 'calendar' in config:
        calendar = config['calendar']
        if (not isinstance(calendar, dict) or calendar.keys() != {'workday', 'weekend', 'holiday'}
                or not all(_bounded(v, .01, 5) for v in calendar.values())):
            raise ValueError('日历系数不正确')
    scores = config.get('scores')
    if not isinstance(scores, dict) or not scores:
        raise ValueError('缺少固定评分权重')
    allowed_stages = {'launch', 'small'} if stage == 'launch' else {stage}
    for name, weights in scores.items():
        if (name not in FIELDS or name.split('.')[0] not in allowed_stages
                or not isinstance(weights, dict) or not weights or weights.keys() - FIELDS[name]
                or not all(_bounded(v, 0, 1000) for v in weights.values()) or not any(weights.values())):
            raise ValueError('评分权重与当前版本不匹配')


def definition(body):
    name = body.get('name')
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= 40 or not name.isprintable():
        raise ValueError('方案名称需为 1 至 40 个可见字符')
    stage, metric, method, label = (body.get(k) for k in ('stage', 'metric', 'method', 'label'))
    if (not all(isinstance(v, str) and 0 < len(v) <= 64 for v in (stage, metric, method, label))
            or method not in ORIGINAL.get(stage, ()) or metric not in METRIC):
        raise ValueError('预测目标或时点不正确')
    validate_config(stage, body.get('config'))
    if metric == 'lock' and body['config'].get('scoring') in ('previousLaunch', 'levels', 'adaptive'):
        raise ValueError('旧版锁单评分依赖当批历史配比，无法固定保存')
    # The wire field "scope" is already used by the browser credential.
    filters = body.get('planScope', {})
    fields = ('brand', 'year', 'model')
    if (not isinstance(filters, dict) or filters.keys() - set(fields)
            or not all(isinstance(value, str) for value in filters.values())):
        raise ValueError('方案筛选范围不正确')
    scope = {key: filters.get(key, '') for key in fields}
    if scope['year'] and not re.fullmatch(r'[0-9]{4}|未知年度', scope['year']):
        raise ValueError('方案年度不正确')
    return dict(name=name.strip(), stage=stage, metric=metric, method=method, label=label, scope=scope,
                unverified=body.get('unverified') is True, config=body['config'],
                target=' · '.join((STAGE[stage], METRIC[metric], method, label)))


def _batch(info):
    # An identical report published twice has different file names, but one validation.
    return json.dumps([info.get('signature') or info['revision'], info.get('params'), info.get('cutoff')])


def _now():
    return datetime.now().isoformat(timespec='seconds')


class SavedPlans:
    """One serialized, resumable queue per live service, independent of open browsers."""

    def __init__(self, path: Path, report: Path):
        self.path = path
        self.report = report
        self.lock = threading.Lock()
        self.current = None
        self.completed = None
        self.worker = None
        self.running = None
        self.closed = False

    @contextmanager
    def connect(self):
        if assert_output_is_private(self.path) != self.path:
            raise ValueError('研究方案数据库路径不正确')
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=8)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute('PRAGMA foreign_keys=ON')
            db.executescript(SCHEMA)
            yield db

    def directory(self, info):
        if not re.fullmatch(r'\d{8}-\d{6}-[0-9a-f]{8}', info.get('revision', '')):
            raise ValueError('回测报告待更新')
        path = self.report.parent / '批次' / info['revision']
        if path.resolve() != path or not path.is_dir():
            raise ValueError('报告批次不可用')
        return path

    def request(self, data, scope, info):
        # The portal scope partitions browser storage. It is NOT an access credential.
        token = data.get('token')
        if (not isinstance(token, str) or not re.fullmatch('[0-9a-f]{64}', token)
                or data.get('scope') != scope):
            raise PermissionError('浏览器身份已变化，请重新打开预测研究')
        owner = sha256((scope + '/' + token).encode('ascii')).hexdigest()
        action = data.get('action')
        reply = dict(local=False, plans=[], revision=info.get('revision', ''))
        if action == 'list' and not self.path.exists():
            return reply
        if action not in ('save', 'delete', 'list', 'retry'):
            raise ValueError('未知方案操作')
        if action != 'list' and (not reply['revision'] or data.get('revision') != reply['revision']):
            raise ValueError('报告批次已更新，请刷新后重试')
        if action == 'save':
            from saved_replay import known_activities
            plan = definition(data)
            plan['knownActivities'] = known_activities(self.directory(info), plan['stage'], plan)
            plan['createdAt'] = _now()
            plan['savedRevision'] = reply['revision']
            with self.connect() as db:
                try:
                    db.execute('INSERT INTO plans VALUES (?,?,?,?,?)',
                               (uuid4().hex, owner, plan['name'], plan['createdAt'], json.dumps(plan)))
                except sqlite3.IntegrityError:
                    raise ValueError('已有同名方案，请换一个名称') from None
        elif action in ('delete', 'retry'):
            key = data.get('id')
            if not isinstance(key, str):
                raise ValueError('方案编号不正确')
            with self.connect() as db:
                if action == 'delete':
                    changed = db.execute('DELETE FROM plans WHERE id=? AND owner=?', (key, owner))
                else:
                    changed = db.execute("""DELETE FROM validations WHERE plan=? AND batch=? AND result IS NULL
                        AND plan IN (SELECT id FROM plans WHERE owner=?)""", (key, _batch(info), owner))
                if not changed.rowcount:
                    raise ValueError('方案不存在或状态已变化')
        self.schedule(info, changed=action in ('save', 'retry'))
        with self.connect() as db:
            for row in db.execute('SELECT * FROM plans WHERE owner=? ORDER BY created DESC, rowid DESC', (owner,)):
                plan = json.loads(row['definition'])
                plan.pop('knownActivities', None)
                plan.update(id=row['id'], history=[], message='',
                            status='running' if self.running == (row['id'], _batch(info)) else 'waiting')
                for run in db.execute('SELECT * FROM validations WHERE plan=? ORDER BY rowid DESC', (row['id'],)):
                    if run['batch'] == _batch(info):
                        plan.update(status='error' if run['error'] else 'done', message=run['error'])
                    if run['result']:
                        plan['history'].append(dict(revision=run['revision'], cutoff=run['cutoff'],
                                                    validatedAt=run['validated'], **json.loads(run['result'])))
                reply['plans'].append(plan)
        return reply

    def schedule(self, info, *, changed=False):
        if not info.get('revision') or not self.path.is_file():
            return
        with self.lock:
            if self.closed:
                return
            if not self.current or info.get('generated_at', '') >= self.current.get('generated_at', ''):
                self.current = info.copy()
            if changed:
                self.completed = None
            if self.completed == _batch(self.current):
                return
            if self.worker and self.worker.is_alive():
                return
            self.worker = threading.Thread(target=self._process, name='forecast-plan-review', daemon=True)
            self.worker.start()

    def _process(self):
        try:
            while True:
                with self.lock:
                    if self.closed:
                        return
                    info = self.current
                    batch = _batch(info)
                    with self.connect() as db:
                        row = db.execute("""SELECT id,definition FROM plans p WHERE NOT EXISTS
                            (SELECT 1 FROM validations v WHERE v.plan=p.id AND v.batch=?)
                            ORDER BY created, rowid LIMIT 1""", (batch,)).fetchone()
                    if not row:
                        self.completed = batch
                        self.worker = None
                        return
                    key = row['id']
                    self.running = (key, batch)
                result, error = None, ''
                try:
                    from saved_replay import evaluate
                    result = json.dumps(evaluate(self.directory(info), json.loads(row['definition'])), allow_nan=False)
                except (ValueError, RuntimeError) as exc:
                    LOGGER.exception('保存方案验证失败，批次=%s，方案=%s', info['revision'], key)
                    error = str(exc) if str(exc).startswith(('回测报告与', '本批次缺少', '已保存方案回放')) else '本批验证失败，请重试或检查报告版本'
                except Exception:
                    LOGGER.exception('保存方案验证失败，批次=%s，方案=%s', info['revision'], key)
                    error = '本批验证失败，请重试或检查报告版本'
                with self.connect() as db:
                    # Deleting a plan while Edge is replaying must not revive it.
                    db.execute("""INSERT OR IGNORE INTO validations
                        SELECT id,?,?,?,?,?,? FROM plans WHERE id=?""",
                        (batch, info['revision'], info.get('cutoff', ''), _now(), result, error, key))
                self.running = None
        except Exception:
            LOGGER.exception('读取保存方案任务失败，下一轮重新检查')
            self.running = None

    def close(self):
        with self.lock:
            self.closed = True
