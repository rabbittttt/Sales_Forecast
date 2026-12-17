"""Run the production sales forecast against historical information cutoffs."""
from __future__ import annotations

import argparse
import hashlib
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import json
import logging
import re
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
from core.summary_sqlite import open_workbook
from replay import DAY, Edition, as_date, checkpoints, quantity, steady_periods
from backtest_runtime import OUTPUTS, REPORT, browser_runtime
from report import publish
import study


def expected(case, edition):
    stage, model = case['stage'], case['model']
    if stage == 'steady':
        return {('滚动平销', key): (edition.steady_actual(model, a, b), a.isoformat(), b.isoformat())
                for key, (a, b) in steady_periods(as_date(case['asOf'])).items()}
    methods = ['小订预测'] if stage == 'small' else ['参数法'] if case.get('preOpen') else ['进度法', '参数法']
    metrics = ['small_orders'] if stage == 'small' else ['small_to_big', 'direct', 'gross']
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


def cache_directory(summary, edition_signature='', weight_settings=None):
    # Each result belongs to the exact data edition and production/replay code.
    digest = hashlib.sha256(summary.read_bytes())
    digest.update(str(edition_signature).encode())
    digest.update(study.engine_version(weight_settings).encode())
    folder = study.STORE / digest.hexdigest()
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def cache_path(folder, case):
    key = json.dumps(case, sort_keys=True, ensure_ascii=False).encode('utf-8')
    return folder / (hashlib.sha256(key).hexdigest() + '.json')


def evaluate(edition, summary, cases, workers=1):
    grouped, rows = defaultdict(list), []
    cache = cache_directory(summary, getattr(edition, 'signature', ''), getattr(edition, 'weight_settings', None))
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
            rows.extend(score(case, truth, json.loads(saved.read_text(encoding='utf-8'))))
        else:
            grouped[(case['cutoff'], case.get('hourEnd'))].append((case, truth))
    batches = list(grouped.items())
    if batches:
        workers = min(workers, len(batches))
        print(f'运行 {len(batches)} 个数据截点，{workers} 个工作线程。', flush=True)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            jobs = [pool.submit(run_batches, edition, summary, batches[i::workers], i + 1, cache) for i in range(workers)]
            for job in jobs:
                rows.extend(job.result())
    return rows


def run_batches(edition, summary, batches, number, cache):
    """Reuse only predictions with identical replay inputs, never actuals or scores."""
    rows = []
    worker = None
    engine = study.engine_version(getattr(edition, 'weight_settings', None)).encode()
    reused = computed = 0
    try:
        for i, ((cutoff, hour), items) in enumerate(batches, 1):
            data = edition.payload(summary, as_date(cutoff), hour)
            # Hash the exact payload seen by the browser, including reference
            # data and their order. Keep one previous result per checkpoint.
            # Aliases are an unordered lookup built from a set. Their insertion
            # order differs between Python processes. Never reorder reference lists.
            if data and data.get('model_aliases'):
                data = {**data, 'model_aliases': dict(sorted(data['model_aliases'].items()))}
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


@contextmanager
def report_stage(batches):
    # Serialize only staging and the final rename, not browser evaluation.
    with file_lock(batches.parent / '.backtest-stage.lock'):
        _cleanup_report_stages(batches)
        with tempfile.TemporaryDirectory(dir=batches, prefix='.backtest-') as folder:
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
    summary = forecast_summary_path()
    with open_workbook(forecast_database_path(), source_path=summary) as workbook:
        edition, signature = Edition(workbook), workbook.signature
    edition.signature = signature
    cases = list(checkpoints(edition, days, args.stage or ('small', 'launch', 'steady'), args.model, include_open=True))
    if not cases:
        parser.error('指定条件未找到可回测的历史活动')
    params = study.version(edition.weight_settings)
    raw = evaluate(edition, summary, cases, args.workers)
    # Reject an edition change between loading, browser evaluation and publication.
    with open_workbook(forecast_database_path(), source_path=summary, signature=signature):
        pass
    if params != study.version():
        raise RuntimeError('回放期间算法或参数版本已变化，请重新运行')
    from selection import enrich
    rows = enrich(edition, raw)
    for row in rows:
        row.update(batch=signature, params=params, source='现有汇总回算')
    study.mark_test_batch(signature)
    destination.mkdir(parents=True, exist_ok=True)
    batches = destination / '批次'
    batches.mkdir(exist_ok=True)
    with report_stage(batches) as stage:
        publish(stage, rows, edition.as_of.isoformat(), signature, args.days)
        # Report preparation also builds the comparison inputs and can span a settings change.
        if params != study.version():
            raise RuntimeError('报告生成期间算法或参数版本已变化，请重新运行')
        name = datetime.now().strftime('%Y%m%d-%H%M%S') + '-' + uuid4().hex[:8]
        stage.rename(batches / name)
    # Publish the index only after all of its immutable CSVs are available.
    index = (batches / name / '回测报告.html').read_text(encoding='utf-8')
    info = dict(revision=name, generated_at=datetime.now().isoformat(timespec='seconds'),
                cutoff=(edition.as_of - DAY).isoformat(), signature=signature, params=params)
    def linked(html):
        html = html.replace('<head>', '<head><!--forecast-run ' + study.json_text(info) + ' -->', 1)
        for filename in ('回测明细.csv', '分时点汇总.csv', '方法对比.csv'):
            html = html.replace(f'href="{filename}"', f'href="批次/{name}/{filename}"')
        return html

    online = batches / name / 'online.html'
    online.write_text(linked(online.read_text(encoding='utf-8')), encoding='utf-8')
    index = linked(index)
    with tempfile.NamedTemporaryFile(dir=destination, mode='w', encoding='utf-8', delete=False) as handle:
        handle.write(index)
    temporary = Path(handle.name)
    # Report assembly (including archived inputs) may be lengthy too.
    try:
        with open_workbook(forecast_database_path(), source_path=summary, signature=signature):
            pass
        if params != study.version():
            raise RuntimeError('发布前算法或参数版本已变化，请重新运行')
    except Exception:
        temporary.unlink(missing_ok=True)
        raise
    if args.if_missing:
        # Do not replace a report published manually during a long replay.
        try:
            report.hardlink_to(temporary)
        except FileExistsError:
            return
        finally:
            temporary.unlink(missing_ok=True)
    else:
        temporary.replace(report)
    print(f'报告已生成 {destination}；{len(cases)} 个业务时点，{len(rows)} 条指标记录。')


if __name__ == '__main__':
    main()
