"""First-use generation of the server's private backtest report."""
import logging
from pathlib import Path
import re
import subprocess
import sys
import threading

from backtest_runtime import REPORT

LOGGER = logging.getLogger(__name__)
HERE = Path(__file__).resolve().parent


class ReportJob:
    """Share a single replay across visitors. Only the fixed local CLI is allowed."""

    waiting_page = (HERE / 'pending.html').read_bytes()

    def __init__(self, report=REPORT):
        self.report = report
        self.lock = threading.Lock()
        self.process = None
        self.closed = False
        self.progress = ''
        self.error = ''

    def status(self, *, start=False, retry=False):
        with self.lock:
            if self.report.is_file():
                return {'state': 'ready'}
            if self.closed:
                return {'state': 'error', 'message': '服务正在停止'}
            if self.process is None and (retry or (start and not self.error)):
                self.progress = self.error = ''
                LOGGER.info('未找到历史预测回测报告，开始后台生成：%s', self.report)
                try:
                    self.process = subprocess.Popen(
                        [sys.executable, '-B', '-X', 'utf8', '-u', str(HERE / 'run.py'),
                         '--if-missing', '--workers', '1', '--output', str(self.report.parent)],
                        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                        encoding='utf-8', errors='replace',
                        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
                except OSError:
                    LOGGER.exception('无法启动回测进程')
                    self.error = '无法启动回测进程'
                else:
                    threading.Thread(target=self._watch, args=(self.process,),
                                     name='forecast-backtest', daemon=True).start()
            if self.error:
                return {'state': 'error', 'message': self.error}
            return {'state': 'building' if self.process else 'idle', 'progress': self.progress}

    def _watch(self, process):
        message = '回测报告生成失败'
        try:
            with process, process.stdout:
                for line in process.stdout:
                    LOGGER.info('预测回测 | %s', line.rstrip())
                    if match := re.search(r'已计算 (\d+/\d+) 个数据截点', line):
                        with self.lock:
                            self.progress = match[1]
                    if 'playwright' in line.lower() or 'browserType.launch' in line:
                        message = '回测浏览器环境不可用'
                    elif '未找到可回测的历史活动' in line:
                        message = '没有可回测的历史活动'
                    elif 'SummaryDatabaseError' in line:
                        message = '销量汇总批次不可用'
        finally:
            with self.lock:
                self.process = None
                if self.report.is_file():
                    LOGGER.info('预测回测报告已就绪：%s', self.report)
                elif not self.closed:
                    self.error = message
                    LOGGER.error('预测回测未生成报告，退出码=%s，路径=%s', process.returncode, self.report)

    def close(self):
        with self.lock:
            self.closed = True
            if self.process is not None and self.process.poll() is None:
                self.process.terminate()
