"""Run the production sales forecast against historical information cutoffs."""
from __future__ import annotations

import argparse
import hashlib
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import json
import logging
import re
import shutil
import stat
import time
from contextlib import contextmanager
from pathlib import Path
from datetime import datetime
import subprocess
import sys
import tempfile
from uuid import uuid4

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / 'scripts' / 'generate_html'))

from core.build_lock import file_lock
from core.data_paths import assert_output_is_private, forecast_database_path, forecast_summary_path
from core.order_source import summary_excel
from core.summary_sqlite import open_workbook
from core.summary_temp import publication_lock
from replay import DAY, LAUNCH_DAILY, Edition, as_date, checkpoints, quantity, steady_periods
from backtest_runtime import OUTPUTS, REPORT, browser_runtime
from lab_inputs import InputPool, visible_input
from report import publish
import study


def expected(case, edition):
    stage, model = case['stage'], case['model']
    if stage == 'steady':
        return {('滚动平销', key): (edition.steady_actual(model, a, b), a.isoformat(), b.isoformat())
                for key, (a, b) in steady_periods(as_date(case['asOf'])).items()}
    methods = ['小订预测'] if stage == 'small' else ['参数法'] if case.get('preOpen') else ['进度法', '参数法']
    metrics = ('small_orders',) if stage == 'small' else LAUNCH_DAILY
    return {(method, metric): (edition.terminal(model, metric), '', '') for method in methods for metric in metrics}


def score(case, truth, predictions):
    indexed = {(r['method'], r['metric']): r for r in predictions}
    if len(indexed) != len(predictions) or (predictions and indexed.keys() != truth.keys()):
        raise ValueError(f'预测工作区和回测指标不一致 {case} {list(indexed)}')
    for key, (actual, start, end) in truth.items():
        result = indexed.get(key, {})
        if result and start and (result.get('periodStart'), result.get('periodEnd')) != (start, end):
            raise ValueError(f'平销预测与验真区间不同 {case} {key}')
        forecast = result.get('prediction')
        if forecast is not None and not quantity(forecast):
            raise ValueError(f'预测值无效 {case} {key} {forecast}')
        if actual is None:
            status, reason = '缺实绩', '缺少有效终值或完整区间锁单实绩'
        elif forecast is None:
            status, reason = '未出数', case.get('skip') or result.get('reason') or '当前日期无可用预测对象'
        else:
            status, reason = '可评分', ''
        yield {**case, **result, 'method': key[0], 'metric': key[1], 'periodStart': start, 'periodEnd': end,
               'prediction': forecast, 'actual': actual, 'error': forecast - actual if status == '可评分' else None,
               'status': status, 'reason': reason}


def load_edition():
    """Pin one verified sales summary without locking the publisher during replay."""
    summary = forecast_summary_path()
    with publication_lock(summary):
        book = open_workbook(forecast_database_path(), source_path=summary_excel(summary))
        snapshot_at = datetime.now().isoformat(timespec='microseconds')
    # open_workbook already detached the SQLite backup from the published file.
    with book:
        edition = Edition(book)
        edition.signature = book.signature
        edition.source_sha256 = book.source_sha256
        edition.snapshot_at = snapshot_at
    print(f'已固定回测快照，批次={edition.signature}，数据截止={edition.cutoff}，取数时间={snapshot_at}', flush=True)
    return edition


def cache_directory(edition):
    # Never re-read the shared XLSX after the snapshot has been verified.
    identity = [edition.source_sha256, edition.signature, study.engine_version(edition.weight_settings)]
    digest = hashlib.sha256(study.json_text(identity).encode())
    folder = study.STORE / digest.hexdigest()
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def cache_path(folder, case):
    key = json.dumps(case, sort_keys=True, ensure_ascii=False).encode('utf-8')
    return folder / (hashlib.sha256(key).hexdigest() + '.json')


def evaluate(edition, cases, workers=1, inputs=None):
    grouped, rows = defaultdict(list), []
    cache = cache_directory(edition)
    hits = 0
    for case in cases:
        truth = expected(case, edition)
        # Schedule work only. Never pass future coverage or truth to the calculator.
        if (case['stage'] == 'steady' and as_date(truth['滚动平销', '4W'][2]) < edition.as_of
                and all(value is None for value, _, _ in truth.values())):
            case = dict(case, skip='四个目标周均缺完整锁单实绩')
        # The production steady page refuses to bridge any missing elapsed
        # day, even if a weekly total is available. Check only the visible prefix.
        if case['stage'] == 'steady' and not case.get('skip') and case['day'] > 1:
            locks = edition.daily.get(case['model'], {})
            cutoff = as_date(case['cutoff'])
            if any(not quantity(locks.get(cutoff - i * DAY)) for i in range(case['day'] - 1)):
                case = dict(case, skip='平销开始以来已结束日交车锁单缺失')
        if case.get('skip'):
            rows.extend(score(case, truth, []))
        elif (saved := cache_path(cache, case)).is_file():
            hits += 1
            rows.extend(score(case, truth, json.loads(saved.read_text(encoding='utf-8'))))
        else:
            grouped[(case['cutoff'], case.get('hourEnd'))].append((case, truth))
    batches = list(grouped.items())
    print(f'历史回放共 {len(cases)} 个业务时点，批次缓存命中 {hits} 个，待核对输入 {sum(len(items) for _, items in batches)} 个', flush=True)
    if batches:
        workers = min(workers, len(batches))
        print(f'运行 {len(batches)} 个数据截点，{workers} 个工作线程。', flush=True)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            jobs = [pool.submit(run_batches, edition, batches[i::workers], i + 1, cache, inputs) for i in range(workers)]
            for job in jobs:
                rows.extend(job.result())
    return rows


def run_batches(edition, batches, number, cache, inputs):
    """Reuse only predictions with identical replay inputs, never actuals or scores."""
    rows = []
    worker = None
    engine = study.engine_version(edition.weight_settings).encode()
    reused = computed = 0
    try:
        for i, ((cutoff, hour), items) in enumerate(batches, 1):
            data = visible_input(edition, as_date(cutoff), hour)
            if inputs is not None:
                inputs.add(cutoff, hour, data)
            payload = study.json_text(data)
            digest = hashlib.sha256(engine + payload.encode()).hexdigest()
            pending, results = [], {}
            for index, (case, _) in enumerate(items):
                previous = cache_path(study.STORE / 'points', case)
                if previous.is_file():
                    try:
                        entry = json.loads(previous.read_bytes())
                        if entry['digest'] == digest and isinstance(entry['predictions'], list):
                            results[index] = entry['predictions']
                            reused += 1
                            continue
                    except (ValueError, KeyError, TypeError, OSError):
                        pass  # An unavailable point cache only costs a replay.
                pending.append(index)

            if pending:
                if worker is None:
                    executable, env = browser_runtime()
                    worker = subprocess.Popen([executable, str(HERE / 'score.cjs')], env=env,
                                              stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                              text=True, encoding='utf-8')
                cases = [items[index][0] for index in pending]
                worker.stdin.write('{"data":' + payload + ',"cases":' + study.json_text(cases) + '}\n')
                worker.stdin.flush()
                response = worker.stdout.readline()
                if not response:
                    raise RuntimeError(f'预测工作区执行失败，最近批次 {cutoff}，见上方浏览器错误')
                output = json.loads(response)
                if len(output) != len(pending):
                    raise ValueError(f'回测批次不完整 {cutoff}')
                results.update(zip(pending, output))
                computed += len(pending)

            for index, (case, truth) in enumerate(items):
                predictions = results[index]
                rows.extend(score(case, truth, predictions))
                study.atomic(cache_path(cache, case), predictions)
                if index in pending:
                    study.atomic(cache_path(study.STORE / 'points', case),
                                 {'digest': digest, 'predictions': predictions})
            if i == 1 or i % 10 == 0 or i == len(batches):
                print(f'批组 {number} 已计算 {i}/{len(batches)} 个数据截点，复用 {reused}，回放 {computed}', flush=True)
    finally:
        if worker is not None:
            worker.stdin.close()
            worker.stdout.close()
            if worker.wait() and sys.exc_info()[0] is None:
                raise RuntimeError('预测工作区退出异常')
    return rows


def _cleanup_report_stages(batches):
    # Published names are YYYYMMDD-HHMMSS-xxxxxxxx. Only touch staging
    # directories; older releases used tempfile's generic "tmp" prefix.
    try:
        if batches.resolve() != batches:
            return
        folders = list(batches.iterdir())
    except (OSError, RuntimeError):
        logging.warning('暂时无法检查回测临时目录，将在下次生成时重试', exc_info=True)
        return
    cutoff = time.time() - 86400
    names = {'回测明细.csv', '分时点汇总.csv', '方法对比.csv', '回测报告.html', 'online.html'}
    for folder in folders:
        if not re.fullmatch(r'(?:\.backtest-|tmp)[a-z0-9_]{8}', folder.name):
            continue
        try:
            info = folder.lstat()
            if (not stat.S_ISDIR(info.st_mode) or folder.resolve() != folder
                    or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                continue
            files = list(folder.iterdir())
            # A legacy directory has no lock. Require a recognizable report
            # and a full day without writes, never just its generic name.
            if folder.name.startswith('tmp') and (
                    folder / '回测明细.csv' not in files or info.st_mtime > cutoff
                    or any(p.lstat().st_mtime > cutoff for p in files)):
                continue
            if not all((p.name in names or re.fullmatch(r'(?:pool|points|curves|details)-[0-9]+\.json', p.name))
                       and stat.S_ISREG(p.lstat().st_mode) and p.resolve() == p
                       and not getattr(p.lstat(), 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
                       for p in files):
                continue
            for item in files:
                item.unlink()
            folder.rmdir()
            logging.info('已清理遗留回测临时目录 %s', folder.name)
        except (OSError, RuntimeError):
            logging.warning('回测临时目录暂未清理，下次重试：%s', folder.name, exc_info=True)


class Publication:
    """One wait budget for the whole publication. Never repeat the replay or report assembly."""
    def __init__(self):
        self.waited = 0

    def attempt(self, step, path, operation):
        retries = 0
        delay = 1
        while True:
            try:
                result = operation()
            except OSError as exc:
                code = getattr(exc, 'winerror', None)
                if code not in (5, 32, 33) and not (code is None and isinstance(exc, PermissionError)):
                    raise
                reason = f'WinError {code}' if code is not None else f'errno {exc.errno}'
                details = f'步骤={step}，路径={path}，{reason}，累计等待={self.waited}秒'
                if self.waited >= 60:
                    print(f'回测发布重试超时，{details}', flush=True)
                    raise
                retries += 1
                wait = min(delay, 60 - self.waited)
                print(f'回测发布重试，第{retries}次，{wait}秒后重试，{details}', flush=True)
                time.sleep(wait)
                self.waited += wait
                delay = min(10, delay * 2)
            else:
                if retries:
                    print(f'回测发布重试成功，步骤={step}，重试={retries}次，累计等待={self.waited}秒', flush=True)
                return result


@contextmanager
def report_stage(batches):
    # Serialize report assembly and index publication, never the replay or live updates.
    with file_lock(batches.parent / '.backtest-stage.lock'):
        _cleanup_report_stages(batches)
        with tempfile.TemporaryDirectory(dir=batches, prefix='.backtest-', ignore_cleanup_errors=True) as folder:
            yield Path(folder)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--days', default='all', help='要评估的完整日序，例如 1,2,3,7,14；all 为所有未收官日。')
    parser.add_argument('--stage', choices=('small', 'launch', 'steady'), action='append')
    parser.add_argument('--model', action='append', help='精确活动名；平销使用主代际。可重复。')
    parser.add_argument('--workers', type=int, choices=range(1, 9), default=2, help='并行回放数，默认 2。')
    parser.add_argument('--output', type=Path, default=REPORT.parent)
    parser.add_argument('--if-missing', action='store_true', help='仅补齐缺失的回测报告，保留已有报告')
    args = parser.parse_args()
    days = None if args.days == 'all' else {int(s) for s in args.days.split(',')}
    if days is not None and any(d < 1 for d in days):
        parser.error('日序必须为正整数')
    destination = assert_output_is_private(args.output)
    if not destination.is_relative_to(OUTPUTS):
        parser.error('回测报告只能写入本项目 analysis_outputs 的子目录')
    report = destination / REPORT.name
    if args.if_missing and report.exists():
        return
    started = time.perf_counter()
    edition = load_edition()
    cases = list(checkpoints(edition, days, args.stage or ('small', 'launch', 'steady'), args.model, include_open=True))
    if not cases:
        parser.error('指定条件未找到可回测的历史活动')
    params = study.version(edition.weight_settings)
    inputs = InputPool()
    with study.timed('历史回放及输入打包'):
        raw = evaluate(edition, cases, args.workers, inputs)
    if params != study.version():
        raise RuntimeError('回放期间算法或参数版本已变化，请重新运行')
    from selection import enrich
    rows = enrich(edition, raw)
    for row in rows:
        row.update(batch=edition.signature, params=params, source='现有汇总回算')
    study.mark_test_batch(edition.signature)
    destination.mkdir(parents=True, exist_ok=True)
    batches = destination / '批次'
    batches.mkdir(exist_ok=True)
    publication = Publication()
    with report_stage(batches) as stage:
        if report.exists():
            from report_job import report_info
            if args.if_missing or (publication.attempt('读取原报告', report, lambda: report_info(report))
                                   .get('snapshot_at', '') > edition.snapshot_at):
                print('已有更新的回测报告，保留现有报告。', flush=True)
                return
        with study.timed('报告生成（含方案核对与历史留档）'):
            publish(stage, rows, edition, args.days, inputs)
        # Report preparation also builds the comparison inputs and can span a settings change.
        if params != study.version():
            raise RuntimeError('报告生成期间算法或参数版本已变化，请重新运行')
        name = datetime.now().strftime('%Y%m%d-%H%M%S') + '-' + uuid4().hex[:8]
        with study.timed('发布报告'):
            publication.attempt('批次目录改名', stage, lambda: stage.rename(batches / name))
            publish_index(report, name, edition, params, args.if_missing, publication)
    print(f'回测耗时 | 全部流程={time.perf_counter() - started:.1f}秒', flush=True)
    print(f'报告已生成 {destination}；{len(cases)} 个业务时点，{len(rows)} 条指标记录。')


def publish_index(report, name, edition, params, if_missing, publication):
    # Publish the index only after all of its immutable CSVs are available.
    destination = report.parent
    batches = destination / '批次'
    info = dict(revision=name, generated_at=datetime.now().isoformat(timespec='seconds'),
                cutoff=edition.cutoff, signature=edition.signature, params=params,
                snapshot_at=edition.snapshot_at, source_sha256=edition.source_sha256)
    def linked(html):
        html = html.replace('<head>', '<head><!--forecast-run ' + study.json_text(info) + ' -->', 1)
        for filename in ('回测明细.csv', '分时点汇总.csv', '方法对比.csv'):
            html = html.replace(f'href="{filename}"', f'href="批次/{name}/{filename}"')
        return html

    online = batches / name / 'online.html'
    html = linked(publication.attempt('读取在线报告', online, lambda: online.read_text(encoding='utf-8')))
    publication.attempt('写入在线报告', online, lambda: online.write_text(html, encoding='utf-8'))
    offline = batches / name / '回测报告.html'
    # Header and CSV links precede all embedded data. Copy the large inline
    # blocks verbatim instead of rebuilding the whole report for each link.
    handle = tempfile.NamedTemporaryFile(dir=destination, delete=False)
    temporary = Path(handle.name)
    try:
        with handle, publication.attempt('读取离线报告', offline, lambda: offline.open('rb')) as source:
            for line in source:
                if line.lstrip().startswith(b'<script type="application/json"'):
                    handle.write(line)
                    shutil.copyfileobj(source, handle)
                    break
                handle.write(linked(line.decode('utf-8')).encode('utf-8'))

        def switch():
            if params != study.version():
                raise RuntimeError('发布前算法或参数版本已变化，请重新运行')
            if if_missing:
                # A manual report could have appeared while the first publication waited.
                report.hardlink_to(temporary)
            else:
                temporary.replace(report)

        try:
            publication.attempt('首次发布' if if_missing else '替换报告', report, switch)
        except FileExistsError:
            if not if_missing:
                raise
    finally:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            logging.warning('回测发布临时文件暂未清理 %s', temporary, exc_info=True)


if __name__ == '__main__':
    main()
