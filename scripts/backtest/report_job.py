"""First use, daily checks and manual updates of the private backtest report."""
from datetime import datetime, timedelta
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import sys
import threading

from backtest_runtime import REPORT

LOGGER = logging.getLogger(__name__)
HERE = Path(__file__).resolve().parent


def current_versions():
    from core.data_paths import forecast_database_path, forecast_summary_path
    from core.order_source import summary_excel
    from core.summary_sqlite import open_workbook
    from core.summary_temp import publication_lock
    import study
    summary = forecast_summary_path()
    with publication_lock(summary), open_workbook(forecast_database_path(), source_path=summary_excel(summary)) as book:
        signature = book.signature
    return signature, study.version()


def report_info(path):
    """Read the compact publication header, including older CLI reports."""
    with path.open('rb') as handle:
        header = handle.read(128 * 1024).decode('utf-8', errors='ignore')
    stamp = re.search(r'<!--forecast-run ([^ ]+) -->', header)
    if stamp:
        return json.loads(stamp[1])
    batch = re.search(r'href="批次/(\d{8}-\d{6}-[0-9a-f]{8})/', header)
    versions = re.search(r'<code>([0-9a-f]{64}) · ([0-9a-f]{12}-[0-9a-f]{12})</code>', header)
    date = re.search(r'数据判定日 (\d{4}-\d{2}-\d{2})', header)
    info = {'revision': batch[1] if batch else str(path.stat().st_mtime_ns)}
    if versions:
        info.update(signature=versions[1], params=versions[2])
    if date:
        info['cutoff'] = (datetime.fromisoformat(date[1]).date() - timedelta(days=1)).isoformat()
    if batch:
        info['generated_at'] = datetime.strptime(batch[1][:15], '%Y%m%d-%H%M%S').isoformat()
    return info


class ReportJob:
    """Share a single replay across visitors. Only the fixed local CLI is allowed."""

    waiting_page = (HERE / 'pending.html').read_bytes()

    def __init__(self, report=REPORT, *, plans_path=None):
        self.report = report
        self.plans = None
        if plans_path is not None:
            from saved_store import SavedPlans
            self.plans = SavedPlans(plans_path, report)
        self.lock = threading.Lock()
        self.process = None
        self.closed = False
        self.progress = ''
        self.error = ''
        self._file_key = None
        self._checked = None

    def _publication(self):
        try:
            stat = self.report.stat()
        except FileNotFoundError:
            return {}
        key = (stat.st_mtime_ns, stat.st_size, stat.st_ino)
        if key != self._file_key:
            if self.report.resolve() != self.report:
                raise ValueError('回测报告路径不能指向其他文件')
            self._info = report_info(self.report)
            self._file_key = key
        return self._info

    def status(self, *, start=False, retry=False, refresh=False):
        with self.lock:
            info = self._publication()
            public = {k: info[k] for k in ('revision', 'generated_at', 'cutoff') if k in info}
            if self.closed:
                return {'state': 'error', 'message': '服务正在停止', **public}
            if self.process is None and (refresh or retry or (start and not info and not self.error)):
                self._launch(refresh=bool(info))
            # A first publication can be opened as soon as the atomic rename succeeds.
            if self.process and (not info or self._previous == info.get('revision')):
                return {'state': 'building', 'progress': self.progress, **public}
            if self.error:
                return {'state': 'error', 'message': self.error, **public}
            return {'state': 'ready' if info else 'idle', **public}

    def _launch(self, *, refresh):
        self.progress = self.error = ''
        self._previous = self._publication().get('revision')
        LOGGER.info('预测回测%s：%s', '开始后台更新' if refresh else '首次生成', self.report)
        # Leave CPU for the live forecast. The CLI runs isolated browsers per worker.
        cpus = getattr(os, 'process_cpu_count', os.cpu_count)() or 1
        workers = 2 if cpus >= 4 else 1
        command = [sys.executable, '-B', '-X', 'utf8', '-u', str(HERE / 'run.py'),
                   '--workers', str(workers), '--output', str(self.report.parent)]
        if not refresh:
            command.append('--if-missing')
        try:
            self.process = subprocess.Popen(
                command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                encoding='utf-8', errors='replace',
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        except OSError:
            LOGGER.exception('无法启动回测进程')
            self.error = '无法启动回测进程'
        else:
            threading.Thread(target=self._watch, args=(self.process,),
                             name='forecast-backtest', daemon=True).start()

    def check_daily(self, now):
        # The main monitor has already published a consistent summary. Never
        # build the first report for installations that don't use research.
        day = now.date().isoformat()
        if now.hour < 1 or self._checked == day:
            return
        marker = self.report.parent / '.last-check'
        if marker.is_file() and marker.read_text(encoding='utf-8').strip() == day:
            self._checked = day
            return
        with self.lock:
            if self.closed or self.process:
                return
            if not self.report.is_file():
                self._checked = day
                return
        current = current_versions()
        with self.lock:
            if self.closed or self.process:
                return
            info = self._publication()
            if info and (info.get('signature'), info.get('params')) != current:
                LOGGER.info('预测回测每日检查：汇总批次或算法版本变化')
                self._launch(refresh=True)
            else:
                LOGGER.info('预测回测每日检查：沿用现有报告')
            self._checked = day
        if marker.resolve() == marker:
            marker.write_text(day, encoding='utf-8')

    def plan_request(self, data, scope):
        with self.lock:
            info = self._publication()
        if not self.plans or not info or self.closed:
            raise ValueError('当前报告暂不支持保存方案')
        return self.plans.request(data, scope, info)

    def refresh_view_if_needed(self) -> bool:
        with self.lock:
            if self.closed or self.process or not self.report.is_file():
                return False
        import report
        try:
            updated = report.ensure_view_current(self.report)
        except (ValueError, OSError) as exc:
            LOGGER.warning('预测回测视图自动刷新跳过，沿用现有报告：%s', exc)
            return False
        if updated:
            with self.lock:
                self._file_key = None
            LOGGER.info('预测回测视图模板已变化，已自动刷新报告页面：%s', self.report)
        return updated

    def run_daily(self, stop, monitor):
        try:
            self.refresh_view_if_needed()
        except Exception:
            LOGGER.exception('预测回测启动视图刷新失败，沿用现有报告')
        while not stop.is_set():
            try:
                if monitor.status()['state'] == 'ready':
                    self.check_daily(datetime.now())
                    if self.plans:
                        with self.lock:
                            info = self._publication()
                        self.plans.schedule(info)
            except Exception:
                LOGGER.exception('预测回测每日检查失败，稍后重试')
            stop.wait(60)

    def _watch(self, process):
        message = '回测报告生成失败'
        try:
            with process, process.stdout:
                for line in process.stdout:
                    LOGGER.info('预测回测 | %s', line.rstrip())
                    if match := re.search(r'(方案输入|批组 \d+ )已计算 (\d+/\d+) 个数据截点', line):
                        with self.lock:
                            self.progress = ('打包输入 ' if match[1] == '方案输入' else '历史回放 ') + match[2]
                    elif match := re.search(r'方案 A 核对 (\d+/\d+)', line):
                        with self.lock:
                            self.progress = '核对 A ' + match[1]
                    elif line.startswith('回测发布重试，'):
                        with self.lock:
                            self.progress = '正在重试发布回测报告'
                    # A CalledProcessError can mention playwright/driver/node.exe
                    # even when Node failed before launching a browser.
                    if 'ERR_STRING_TOO_LONG' in line or 'Cannot create a string longer than' in line:
                        message = '回测数据超过单次处理的长度上限'
                    elif '回测输入分块读取失败' in line:
                        message = '回测方案输入读取失败'
                    elif ('browserType.launch:' in line or '回测缺少浏览器运行环境' in line
                          or re.search(r"Cannot find module ['\"][^'\"]*playwright|No module named ['\"]playwright", line, re.I)):
                        message = '回测浏览器环境不可用'
                    elif '未找到可回测的历史活动' in line:
                        message = '没有可回测的历史活动'
                    elif line.startswith('回测发布重试超时'):
                        message = '回测发布超时，文件被占用或访问被拒绝'
                    elif 'SummaryDatabaseError' in line:
                        message = '回测启动时销量汇总批次不可用，请待动态预测更新成功后重试'
        finally:
            with self.lock:
                self.process = None
                if process.returncode == 0 and self.report.is_file():
                    LOGGER.info('预测回测报告已就绪：%s', self.report)
                    if self.plans:
                        self.plans.schedule(self._publication())
                elif not self.closed:
                    self.error = message
                    LOGGER.error('预测回测失败，保留上次成功报告，退出码=%s，路径=%s', process.returncode, self.report)

    def close(self):
        with self.lock:
            self.closed = True
            if self.plans:
                self.plans.close()
            if self.process is not None and self.process.poll() is None:
                self.process.terminate()
