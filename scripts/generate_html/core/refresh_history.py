"""Private live_server.log details for a refresh, including attempts that never publish."""
from __future__ import annotations

from datetime import datetime
from pathlib import Path
from uuid import uuid4


def changed_files(before, after):
    """Use the monitor's existing facts. Do not open or hash the input workbooks again."""
    left = {name: (size, stamp) for name, size, stamp in before}
    right = {name: (size, stamp) for name, size, stamp in after}
    return {name: (left.get(name), right.get(name)) for name in left.keys() | right.keys()
            if left.get(name) != right.get(name)}


def _stamp(ns):
    seconds, fraction = divmod(ns, 1_000_000_000)
    try:
        return f"{datetime.fromtimestamp(seconds):%Y-%m-%d %H:%M:%S}.{fraction:09d}"
    except (OSError, ValueError, OverflowError):
        return f"{ns}ns"


def _details(name, before, after):
    def describe(fact):
        if fact is None:
            return "不存在"
        first, second, *digest = fact
        short_hash = f"{second:x}"[:12]
        if name == "config.json":
            return f"配置及权重摘要={short_hash}"
        if Path(name).suffix.lower() in {".sqlite3", ".sqlite", ".db", ".json"} and not digest:
            return f"发布版本=v{first}，摘要={short_hash}"
        value = f"大小={first}字节，修改时间={_stamp(second)}"
        return value + (f"，摘要={digest[0][:12]}" if digest else "")

    action = "新增" if before is None else "移除" if after is None else "变化"
    return f"文件={name} | 操作={action} | 之前={describe(before)} | 之后={describe(after)}"


def _file_state(path):
    try:
        info = path.stat()
        return info.st_ino, info.st_size, info.st_mtime_ns
    except FileNotFoundError:
        return ()
    except OSError:
        return None


class RefreshHistory:
    """One identifier from the first detection through publication, cancellation or failure."""

    def __init__(self, logger, trigger, reason, retry):
        self.logger = logger
        self.prefix = f"[刷新历史] 编号={uuid4().hex[:12]} | 触发={trigger} | 失败重试={'是' if retry else '否'}"
        self.reason = reason
        self.excel = self.sqlite = "未更新"
        self.html = "未发布"

    def log(self, message):
        self.logger.info("%s | %s", self.prefix, message)

    def changes(self, before, after):
        if before.calculation != after.calculation:
            self.log(f"后台计算版本={str(before.calculation)[:12]} → {str(after.calculation)[:12]}")
        for name, pair in sorted(changed_files(before.files, after.files).items()):
            self.log(_details(name, *pair))

    def artifacts(self, before, after):
        if not isinstance(before, list):
            self.log("上次启动检查点缺少有效的汇总文件信息")
            return
        old = {row[0]: row[1:] for row in before if isinstance(row, list) and len(row) == 4
               and isinstance(row[0], str) and isinstance(row[1], int)
               and isinstance(row[2], int) and isinstance(row[3], str)}
        new = {row[0]: row[1:] for row in after}
        for name in sorted(old.keys() | new.keys()):
            if old.get(name) != new.get(name):
                self.log(_details(name, old.get(name), new.get(name)))

    def rebuild(self, build, paths):
        # A failed renderer may already have replaced the two shared results.
        # In that case report only observed file changes, never assume a successful build.
        self.log("开始重算销量汇总并生成网页")
        before = {path: _file_state(path) for path in paths}
        content = None
        try:
            content = build()
            if content:
                self.excel = self.sqlite = "重新生成"
            return content
        finally:
            if not content:
                self.excel = self.sqlite = "未确认"
                for path, old in before.items():
                    new = _file_state(path)
                    if old is None or new is None:
                        continue
                    result = "文件有变化" if old != new else "未更新"
                    if path.suffix.lower() == ".xlsx":
                        self.excel = result
                    elif path.suffix.lower() == ".sqlite3":
                        self.sqlite = result

    def finish(self, result):
        self.log(f"结果={result} | 原因={self.reason} | Excel={self.excel} | SQLite={self.sqlite} | HTML={self.html}")
