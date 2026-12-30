"""Input monitoring and serving of the latest successful forecast."""
from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import date, datetime, timezone
import hashlib
import hmac
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
from pathlib import Path
import re
from shutil import copyfileobj
import sqlite3
import stat
import threading
import time
from typing import Callable
from urllib.parse import parse_qs, quote, unquote, urlsplit

from core.forecast_reports import PublishedReport
from core.release import page_revision
from core.refresh_history import RefreshHistory, changed_files
from core.live_inputs import database_stamp
from core.live_versions import previous_published_page
from core.external_imports import ImportConflict, ImportStore, valid_text
from core.config import SUMMARY_REUSE_UNAVAILABLE, load_config
from core.score_weights import publish_weights, read_weights, WeightConflict, weights_path
from core.campaign_source import CampaignNotPublished, LEGACY_NAME, edition_signature, published_path
from core.data_paths import (
    FORECAST_SUMMARY_NAME, PROJECT_ROOT, forecast_reference_directory,
    forecast_source_files, model_information_directory,
)
REPORT_CHUNK = re.compile(
    r"批次/[0-9]{8}-[0-9]{6}-[a-f0-9]{8}/(?:pool|points|curves|details)-[0-9]+\.json"
)
from core.renderer import FORECAST_PAGE_NAME, FORECAST_PAGE_TITLE, _write_text_atomic, render_page_shell


LOGGER = logging.getLogger(__name__)
CLIENT_PATH = Path(__file__).resolve().parents[1] / "templates" / "forecast-live.js"
REPORT_CSV = re.compile(
    r"(?:批次/[0-9]{8}-[0-9]{6}-[a-f0-9]{8}/)?(?:方法对比|回测明细|分时点汇总)\.csv"
)


@dataclass(frozen=True)
class InputSnapshot:
    day: str
    files: tuple[tuple[str, int, int], ...]
    calculation: str = ""
    identities: tuple[tuple[str, int, int], ...] = ()


def scan_inputs(input_dir: Path, project_root: Path = PROJECT_ROOT) -> InputSnapshot:
    orders = Path(input_dir).resolve()
    paths = forecast_source_files(orders, project_root)
    references = {forecast_reference_directory(project_root).resolve(), model_information_directory(project_root).resolve()}
    for root in references - {orders}:
        if root.is_dir():
            paths.extend(path for path in root.iterdir() if path.suffix.lower() == ".xlsx")
    workbooks = {}
    identities = {}
    for path in paths:
        if path.name.startswith(("~$", ".")) or path.name in {FORECAST_SUMMARY_NAME, LEGACY_NAME}:
            continue
        if isinstance(path, PublishedReport):
            # A catalogue entry has a revision, no Excel file to stat/validate.
            workbooks[path.database / (path.name + ".op2")] = (path.report_id, int(path.revision, 16))
            continue
        try:
            info = path.stat()
        except FileNotFoundError:
            continue  # A broken link or a file removed during the scan.
        if stat.S_ISREG(info.st_mode):
            resolved = path.resolve()
            workbooks[resolved] = (info.st_size, info.st_mtime_ns)
            # Copy tools may preserve length and modification time across replacements.
            identities[str(resolved)] = (info.st_ino, info.st_ctime_ns)
    edition = published_path(project_root)
    _, revision, digest = edition_signature(edition)
    workbooks[edition] = (revision, int(digest, 16))
    config_path = Path(project_root) / "scripts" / "generate_html" / "config.json"
    config = load_config(config_path)
    config["score_weights"] = read_weights(weights_path(project_root))["groups"]
    # The release directory/mtime can change on deployment with identical config.
    # The parsed settings are also the values used for the business-day decision.
    settings = json.dumps(config, sort_keys=True, ensure_ascii=False).encode("utf-8")
    facts = [("config.json", len(settings), int.from_bytes(hashlib.sha256(settings).digest(), "big"))]
    facts.extend((str(path), *workbooks[path]) for path in sorted(workbooks))
    return InputSnapshot(str(config.get("forecast_as_of_date") or date.today().isoformat()),
                         tuple(facts), page_revision(PROJECT_ROOT),
                         tuple((key, *identities[key]) for key in sorted(identities)))


def _input_changes(old: InputSnapshot, new: InputSnapshot) -> tuple[str, bool]:
    """Return a public change description and whether only config changed."""
    changed = changed_files(old.files, new.files)
    changed.update(changed_files(old.identities, new.identities))
    reasons = []
    if old.calculation != new.calculation:
        reasons.append("后台计算代码变化")
    if old.day != new.day:
        reasons.append(f"业务日期由 {old.day} 变为 {new.day}")
    if any(Path(name).name == "config.json" for name in changed):
        reasons.append("预测配置变化")
    if any(Path(name).suffix.lower() in {".sqlite3", ".sqlite", ".db", ".json"} and Path(name).name != "config.json" for name in changed):
        reasons.append("小订与首销发布数据变化")
    if any(Path(name).suffix == ".op2" for name in changed):
        reasons.append("订单预处理报表更新")
    workbooks = [Path(name).stem for name in changed if Path(name).suffix.lower() == ".xlsx"]
    if workbooks:
        categories = ("首销期订单节奏", "小订退订分析", "小订选配比例", "锁单选配比例", "大定选配比例",
                      "销量数据整理", "小订及首销数据整理", "车型基本信息")
        public_types = [kind for kind in categories if any(kind in name for name in workbooks)]
        details = "（" + "、".join(public_types) + "）" if public_types else ""
        reasons.append(f"{len(workbooks)} 份输入工作簿变化{details}")
    config_only = (bool(changed) and old.day == new.day and old.calculation == new.calculation
                   and all(Path(name).name == "config.json" for name in changed))
    return "；".join(reasons), config_only


class _WorkbookStabilizing(Exception):
    pass


def _is_workbook_in_progress(exc: BaseException) -> bool:
    if isinstance(exc, PermissionError):
        return True
    if isinstance(exc, OSError):
        return str(exc).startswith(("工作簿未写完整或格式异常：", "工作簿仍在写入："))
    return False


class LiveMonitor:
    def __init__(self, scan: Callable[[], InputSnapshot], build: Callable[[], bytes],
                 clock=time.monotonic, scan_interval=0.5,
                 output_file: Path | None = None, cache_files: tuple[Path, ...] = (), *,
                 probe=None, validate=None,
                 build_from_current_summary: Callable[[], bytes | None] | None = None,
                 service_version: str = "", page_version: str = "", slices_dir: Path | None = None,
                 stabilize_timeout: float = 15.0, stable_seconds: float = 0):
        self.scan = scan
        self.build = build
        self.clock = clock
        self.scan_interval = scan_interval
        self.stable_seconds = stable_seconds
        self._pending_change = None
        self.probe = probe
        self.validate = validate
        self.stabilize_timeout = stabilize_timeout
        self._stabilizing_since: float | None = None
        self._stabilizing_message = ""
        self._observed = None
        self.output_file = output_file
        self.slices_dir = slices_dir
        self.cache_files = cache_files
        self._db_only = len(cache_files) == 1 and cache_files[0].suffix == ".sqlite3"
        self._build_from_current_summary = build_from_current_summary
        self._startup_summary_checked = False
        self._last_snapshot = None
        self._service_version = service_version
        self._page_version = page_version
        self._refresh_reason = "首次生成当前版本页面"
        self._last_success_at = ""
        self._history: RefreshHistory | None = None
        self._restored = None
        self._lock = threading.Lock()
        self._tick_lock = threading.Lock()
        self._content = None
        self._revision = ""
        self._previous_result = False
        self._state = "starting"
        self._error = ""
        self._applied = None
        self._applied_artifacts = None
        self._next_scan = 0.0

    def seed(self, content: bytes, *, previous: bool = False, reason: str = "", published_at: str = "") -> None:
        with self._lock:
            self._content = content
            self._revision = hashlib.sha256(content).hexdigest()
            self._previous_result = previous
            if reason:
                self._refresh_reason = reason
            if published_at:
                self._state, self._error = "ready", ""
                self._last_success_at = published_at

    @property
    def checkpoint_file(self) -> Path | None:
        return self.output_file.with_name(self.output_file.name + ".state.json") if self.output_file else None

    def _cache_artifacts(self) -> list[list]:
        facts = []
        for path in self.cache_files:
            before = path.stat()
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            after = path.stat()
            if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                raise OSError(f"快速启动依赖正在变化：{path.name}")
            facts.append([str(path.resolve()), after.st_size, after.st_mtime_ns, digest])
        return facts

    def restore(self) -> bool:
        """Make the last page available; verify its inputs on the worker's first scan."""
        self._restored = None
        if self.output_file is None:
            return False
        try:
            content = self.output_file.read_bytes()
            if not content:
                return False
            self.seed(content, previous=True, reason="核验上次生成的页面")
            saved = json.loads(self.checkpoint_file.read_text(encoding="utf-8"))
            if saved.get("schema_version") != 1 or saved.get("revision") != self.page()[1]:
                return False
            source = saved["snapshot"]
            snapshot = InputSnapshot(source["day"], tuple(tuple(row) for row in source["files"]),
                                     source.get("calculation", ""),
                                     tuple(tuple(row) for row in source.get("identities", ())))
            if not isinstance(snapshot.day, str) or not all(
                len(row) == 3 and isinstance(row[0], str) and isinstance(row[1], int) and isinstance(row[2], int)
                for row in (*snapshot.files, *snapshot.identities)
            ):
                return False
            self._restored = (snapshot, saved["artifacts"], saved.get("service_version", ""))
            self._last_snapshot = snapshot
            self._last_success_at = saved.get("last_success_at", "")
            return True
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            # Missing checkpoints from older runs do not hide a usable same-version page.
            return False

    def _save_checkpoint(self, snapshot: InputSnapshot, content: bytes, published_at: str) -> None:
        self._applied_artifacts = None
        try:
            self._applied_artifacts = self._cache_artifacts()
            if self.checkpoint_file is None:
                return
            saved = {"schema_version": 1, "snapshot": asdict(snapshot),
                     "service_version": self._service_version,
                     "revision": hashlib.sha256(content).hexdigest(),
                     "artifacts": self._applied_artifacts, "last_success_at": published_at}
            _write_text_atomic(self.checkpoint_file, json.dumps(saved, ensure_ascii=False))
        except (OSError, ValueError, TypeError):
            # This optional optimization must not fail an already published report.
            LOGGER.warning("快速启动缓存保存失败，下次启动将重新检查并生成", exc_info=True)

    def page(self) -> tuple[bytes | None, str]:
        with self._lock:
            return self._content, self._revision

    def status(self) -> dict:
        with self._lock:
            return {"app": "sales-forecast-live", "state": self._state,
                    "revision": self._revision, "error": self._error,
                    "previous_result": self._previous_result,
                    "service_version": self._service_version, "page_version": self._page_version,
                    "refresh_reason": self._refresh_reason, "last_success_at": self._last_success_at}

    def _set_state(self, state: str, error: str = "", *, reason: str = "") -> None:
        with self._lock:
            self._state, self._error = state, error
            if reason:
                self._refresh_reason = reason
            self._previous_result = state != "ready" and self._content is not None

    def _begin_history(self, reason, *, previous=None, current=None, restored=False):
        trigger = "运行中检查"
        if restored or self._applied is None:
            trigger = "服务重启" if self._content is not None else "服务启动"
        self._history = RefreshHistory(LOGGER, trigger, reason, self._state == "error")
        if current is not None:
            edition = next((f"v{version}" for path, version, _ in current.files
                            if path != "config.json" and Path(path).suffix.lower() != ".xlsx"), "未知")
            self._history.log(f"原因={reason} | 业务日期={current.day} | 车型配置发布版本={edition} | 服务版本={self._service_version[:12]}")
            if previous is not None:
                self._history.changes(previous, current)

    def _finish_history(self, result):
        if self._db_only:
            self._history.excel = "按需导出，本次未写入"
        self._history.finish(result)
        self._history = None

    def _check_restart(self, current, reason):
        """Check a restored page once and keep its evidence in the same refresh record."""
        snapshot, artifacts, service_version = self._restored
        self._restored = None
        if current != snapshot:
            return reason
        try:
            actual = self._cache_artifacts()
        except OSError as exc:
            reason = "共享销量汇总暂不可用"
            self._begin_history(reason, current=current)
            self._history.log(f"汇总检查失败={exc}")
            LOGGER.info("快速启动依赖不可用，重新生成")
            return reason
        if artifacts != actual:
            reason = "共享销量汇总已变化"
            self._begin_history(reason, current=current)
            self._history.artifacts(artifacts, actual)
        elif service_version != self._service_version:
            reason = "程序版本变化，重新生成页面" if service_version else "上次页面未记录程序版本，重新生成页面"
        else:
            self._applied = current
            self._applied_artifacts = actual
            reason = "程序、输入、业务日期与汇总均未变化，复用上次页面"
            LOGGER.info(reason)
        return reason

    def tick(self) -> None:
        if not self._tick_lock.acquire(blocking=False):
            return
        try:
            self._tick()
        except Exception as exc:
            self._pending_change = None
            if isinstance(exc, _WorkbookStabilizing):
                now = self.clock()
                message = str(exc)
                if self._stabilizing_since is None:
                    self._stabilizing_since = now
                if now - self._stabilizing_since < self.stabilize_timeout:
                    retry = min(2.0, self.scan_interval) if self.probe else self.scan_interval
                    self._next_scan = now + retry
                    first_notice = self._state != "stabilizing" or self._stabilizing_message != message
                    self._stabilizing_message = message
                    if self._history is not None:
                        self._finish_history("等待文件稳定")
                    self._set_state("stabilizing", reason=message)
                    if first_notice:
                        LOGGER.info("输入工作簿正在写入，等待文件稳定后自动重试：%s", message)
                    return
                retry = min(5, self.scan_interval) if self.probe else self.scan_interval
                self._next_scan = now + retry
                if self._history is None:
                    self._begin_history(message)
                self._finish_history(f"失败 | 异常=OSError {message}")
                self._set_state("error", message)
                LOGGER.error("动态更新失败，保留上次成功页面，下一轮重新检查：%s", message)
                return
            # A new commit bypasses this delay even after a failed build.
            retry = min(5, self.scan_interval) if self.probe else self.scan_interval
            self._next_scan = self.clock() + retry
            if isinstance(exc, CampaignNotPublished):
                if self.status()["state"] != "awaiting_publication":
                    if self._history is None:
                        self._begin_history(CampaignNotPublished.message)
                    self._finish_history("等待首次发布")
                    LOGGER.info(CampaignNotPublished.message)
                self._set_state("awaiting_publication", reason=CampaignNotPublished.message)
            else:
                if self._history is None:
                    self._begin_history("检查输入失败")
                self._finish_history(f"失败 | 异常={type(exc).__name__} {exc}")
                self._set_state("error", str(exc))
                LOGGER.exception("动态更新失败，保留上次成功页面，下一轮重新检查")
        finally:
            self._tick_lock.release()

    def _tick(self) -> None:
        now = self.clock()
        # Sample before the full scan: an edit during a scan or a failed build
        # must wake the next tick, not become the new baseline unseen.
        try:
            observed = self.probe() if self.probe else None
        except OSError as exc:
            # A temporarily inaccessible folder must not disable the regular scan.
            observed = (exc.errno, exc.filename)
        if now < self._next_scan and observed == self._observed:
            return
        self._observed = observed
        current = self.scan()
        self._next_scan = now + self.scan_interval
        reason, config_only = _input_changes(self._last_snapshot, current) if self._last_snapshot is not None else ("", False)
        restored = self._restored is not None
        if restored:
            reason = self._check_restart(current, reason)
        # A user can edit or remove one output even when the inputs have not changed.
        pair_changed = False
        actual = None
        if current == self._applied and not restored and self.cache_files:
            try:
                actual = self._cache_artifacts()
                pair_changed = actual != self._applied_artifacts
            except OSError:
                pair_changed = True
            if pair_changed:
                reason = "销量汇总数据库变化，重新核对" if self._db_only else "销量汇总文件变化，重新核对 Excel 和数据库"
        if current == self._applied and not pair_changed:
            self._pending_change = None
            self._stabilizing_since = None
            self._stabilizing_message = ""
            if restored or self._state != "ready":
                self._begin_history(reason or "重试检查通过，输入未变化", current=current, restored=restored)
                self._history.excel = self._history.sqlite = self._history.html = "复用"
                self._finish_history("复用上次页面")
            self._set_state("ready", reason=reason)
            return
        # Cold starts are immediate. For later updates require two matching
        # observations, including the identities of any replaced outputs.
        if self.stable_seconds and (self._applied is not None or self._pending_change is not None):
            key = (current, actual)
            if self._pending_change is None or self._pending_change[0] != key:
                self._pending_change = (key, self.clock())
            _, since = self._pending_change
            if self.clock() - since < self.stable_seconds:
                self._next_scan = since + self.stable_seconds
                self._set_state("waiting", reason=reason or "等待输入稳定")
                return
            self._pending_change = None
        if self.validate:
            try:
                self.validate(current, self._applied)
            except OSError as exc:
                if _is_workbook_in_progress(exc):
                    raise _WorkbookStabilizing(str(exc)) from exc
                raise
        self._stabilizing_since = None
        self._stabilizing_message = ""
        if self._history is None:
            self._begin_history(reason or self._refresh_reason, previous=self._last_snapshot, current=current)
        self._set_state("building", reason=reason)
        content = None
        if self._applied is None and self._build_from_current_summary is not None and not self._startup_summary_checked:
            LOGGER.info("检查现有销量汇总，尝试生成当前版本页面")
            content = self._try_reuse()
            self._startup_summary_checked = True
        if content is None:
            if (config_only or pair_changed) and self._applied is not None and self._build_from_current_summary:
                content = self._try_reuse()
            if content is None:
                content = self._history.rebuild(self.build, self.cache_files)
        if not content:
            raise ValueError("生成器未返回有效 HTML")
        self._history.html = "已生成未发布"
        after = self.scan()
        finished = self.clock()
        if after != current:
            self._finish_history("生成期间输入变化，放弃本次页面")
            next_reason = "生成期间：" + _input_changes(current, after)[0]
            if self.stable_seconds:
                self._pending_change = ((after, None), finished)
                self._next_scan = finished + self.stable_seconds
            else:
                self._next_scan = 0
            self._set_state("waiting", reason=next_reason)
            LOGGER.info("生成期间输入再次变化，本次结果不发布")
            return
        published_at = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
        if self.slices_dir is not None:
            day = date.fromisoformat(current.day).isoformat()
            self.slices_dir.mkdir(parents=True, exist_ok=True)
            _write_text_atomic(self.slices_dir / (day + ".html"), content.decode("utf-8"))
            if getattr(self, "keep_inputs", None):
                try:
                    self.keep_inputs(day, content)
                except (OSError, RuntimeError, ValueError):
                    LOGGER.exception("留存回测输入失败，保留原动态发布结果")
        if self.output_file is not None:
            _write_text_atomic(self.output_file, content.decode("utf-8"))
        self._save_checkpoint(current, content, published_at)
        self.seed(content, published_at=published_at)
        self._applied = self._last_snapshot = current
        self._next_scan = finished + self.scan_interval
        self._history.html = "重新生成并发布"
        self._finish_history("成功")
        LOGGER.info("动态预测已更新")

    def _try_reuse(self):
        self._history.log("尝试复用现有汇总生成网页")
        content = self._build_from_current_summary()
        if content:
            self._history.excel = self._history.sqlite = "复用"
        elif content is None:
            self._history.log("现有汇总未通过复用检查，需重算")
        return content

    def run(self, stop: threading.Event, on_first_ready: Callable[[], None] | None = None) -> None:
        while not stop.is_set():
            self.tick()
            if on_first_ready is not None and self.status()["state"] == "ready":
                on_first_ready()
                on_first_ready = None
            if self.probe is None:
                stop.wait(max(0, self._next_scan - self.clock()))
            elif self._state != "waiting" or self.stable_seconds:
                stop.wait(min(0.5, self.scan_interval))


def normalize_prefix(value: str) -> str:
    if value in ("", "/"):
        return "/"
    if not re.fullmatch(r"/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+/?", value):
        raise ValueError("公共前缀须为 /forecast/ 这样的本地路径")
    return value.rstrip("/") + "/"


class SourcePage:
    """Cache a source-mode presentation separately from the published data revision."""
    def __init__(self, templates: Path):
        self.templates = templates
        self.lock = threading.Lock()
        self.key = None
        self.content = None

    def render(self, published: bytes, revision: str) -> bytes:
        with self.lock:
            try:
                signature = tuple(sorted((p.name, p.stat().st_mtime_ns, p.stat().st_size)
                                         for p in self.templates.iterdir() if p.is_file()))
                key = (revision, signature)
                if self.key != key:
                    main = re.search(rb'window\.DASHBOARD_DATA_B64="([A-Za-z0-9+/=]+)";</script>', published)
                    boards = re.search(rb'window\.DASHBOARD_BLOCKS_B64=([^<]*);</script>', published)
                    if not main or not boards:
                        return published
                    html = render_page_shell(self.templates, FORECAST_PAGE_TITLE,
                                             main[1].decode("ascii"), boards[1].decode("utf-8"))
                    self.content = html.encode("utf-8")
                    self.key = key
                return self.content
            except (OSError, ValueError):
                LOGGER.warning("读取前端模板失败，继续使用已生成的页面", exc_info=True)
                return self.content if self.key and self.key[0] == revision else published


class ForecastServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def __init__(self, address, monitor: LiveMonitor, asset_dir: Path | None = None, instance_id="", public_prefix="/", *, import_db=None, source_templates=None, replay=None, score_db=None):
        self.public_prefix = normalize_prefix(public_prefix)
        self.source_page = SourcePage(source_templates) if source_templates is not None else None
        self.monitor = monitor
        self.replay = replay
        self.report_job = None
        self.replay_lock = threading.Lock()
        self.instance_id = instance_id
        self.imports = ImportStore(import_db) if import_db is not None else None
        self.import_revision = str(time.monotonic_ns())
        self.score_db = score_db
        self._score_lock = threading.Lock()
        self._score_stamp = None
        self._score_valid_until = 0
        self.forecast_secret = os.environ.get("SALES_FORECAST_PROXY_SECRET", "")
        self.asset_dir = asset_dir
        super().__init__(address, ForecastHandler)

    def weight_revision(self):
        # Only the version is shared across users. Resolve admin rights on each request.
        with self._score_lock:
            stamp = database_stamp(self.score_db)
            if stamp != self._score_stamp or time.monotonic() >= self._score_valid_until:
                self._score_revision = read_weights(self.score_db)["revision"]
                self._score_stamp = stamp
                self._score_valid_until = time.monotonic() + 30
            return self._score_revision

    def save_weights(self, actor, data):
        result = publish_weights(self.score_db, actor, data)
        with self._score_lock:
            self._score_stamp = None
        return result["revision"]


class ForecastHandler(BaseHTTPRequestHandler):
    def do_HEAD(self):
        self._respond(head=True)

    def do_GET(self):
        self._respond(head=False)

    def _import_api(self, head=False):
        def reply(body, status=200):
            self._send(json.dumps(body, ensure_ascii=False).encode(), "application/json; charset=utf-8", status, head)

        try:
            params = parse_qs(urlsplit(self.path).query)
            model = params.get("model", [""])[0]
            if not valid_text(model):
                raise ValueError("车型无效")
            if self.command == "POST":
                if self.headers.get_content_type() != "application/json" or self.headers.get("X-Forecast-Import") != "1":
                    return reply({"error": "请求格式不正确"}, 415)
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 16 * 1024 * 1024:
                    return reply({"error": "请求大小不符合要求"}, 413)
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict) or "record" not in data:
                    raise ValueError("缺少导入记录")
                result = self.server.imports.write(model, data.get("revision"), data["record"])
                self.server.import_revision = str(time.monotonic_ns())
            else:
                result = self.server.imports.read(model, int(params.get("known", ["-1"])[0]))
            reply(result)
        except ImportConflict:
            reply({"error": "其他人已更新该车型，请核对最新数据后重试"}, 409)
        except (ValueError, RecursionError, OverflowError):
            reply({"error": "导入数据格式或数量无效"}, 400)
        except (OSError, sqlite3.Error):
            LOGGER.exception("读写共享导入失败")
            reply({"error": "共享导入存储暂不可用"}, 503)

    def _weight_admin(self):
        secret = self.server.forecast_secret
        keys = self.headers.get_all("X-PlanHub-Forecast-Key", [])
        actors = self.headers.get_all("X-PlanHub-Forecast-Admin", [])
        if (len(keys) == len(actors) == 1 and re.fullmatch(r"[a-f0-9]{64}", secret)
                and keys[0].isascii() and hmac.compare_digest(keys[0], secret)
                and re.fullmatch(r"[a-zA-Z0-9_.+@\\-]{1,100}", actors[0])):
            return actors[0]
        return None

    def _save_weights(self):
        def reply(code, **payload):
            self._send(json.dumps(payload, ensure_ascii=False).encode(), "application/json; charset=utf-8", code)

        actor = self._weight_admin()
        if not actor:
            return reply(403, error="仅工作台管理员可修改正式评分权重")
        if self.headers.get_content_type() != "application/json" or self.headers.get("X-Forecast-Weights") != "1":
            return reply(403, error="请求来源或格式无效")
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 16384:
                return reply(413, error="评分设置大小无效")
            data = json.loads(self.rfile.read(length))
            reply(200, revision=self.server.save_weights(actor, data))
        except WeightConflict:
            reply(409, error="权重已被其他管理员更新，请刷新后重新核对")
        except (ValueError, RecursionError, OverflowError):
            reply(400, error="评分设置无效，请核对指标和权重合计")
        except (OSError, sqlite3.Error):
            LOGGER.exception("正式评分权重写入失败")
            reply(503, error="评分权重暂时无法保存")

    def do_POST(self):
        # Older clients may omit Fetch Metadata. Each route also requires its own header.
        sites = self.headers.get_all("Sec-Fetch-Site", [])
        if sites and sites not in (["same-origin"], ["none"]):
            return self._send(json.dumps({"error": "请求来源无效"}).encode(), "application/json; charset=utf-8", 403)
        path = urlsplit(self.path).path
        if self.server.score_db and path in ("/api/score-weights", self.server.public_prefix + "api/score-weights"):
            self._save_weights()
        elif self.server.imports and path in ("/api/imports", self.server.public_prefix + "api/imports"):
            self._import_api()
        elif self.server.report_job and path in ("/api/backtest", self.server.public_prefix + "api/backtest"):
            action = self.headers.get("X-Forecast-Report")
            if action == "plans":
                self._research_plans()
                return
            if action not in ("start", "retry", "refresh"):
                self.send_error(403)
                return
            self._report_status(action)
        else:
            self.send_error(404)

    def _headers(self, length: int, content_type: str, status=200, download=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "base-uri 'self'; object-src 'none'")
        if download:
            self.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + quote(download))
        self.end_headers()

    def _storage_meta(self):
        # Namespace only. A plan also requires a separate browser credential.
        scopes = self.headers.get_all("X-PlanHub-Forecast-Storage", [])
        if len(scopes) == 1 and re.fullmatch(r"[0-9a-f]{64}", scopes[0]):
            return f'<meta name="forecast-storage-scope" content="{scopes[0]}">'.encode("ascii")
        return b""

    def _send(self, content: bytes, content_type: str, status=200, head=False):
        if content_type.startswith("text/html") and (meta := self._storage_meta()):
            content = content.replace(b"</head>", meta + b"</head>", 1)
        self._headers(len(content), content_type, status)
        if not head:
            self.wfile.write(content)

    def _research_plans(self):
        status = 200
        try:
            scopes = self.headers.get_all("X-PlanHub-Forecast-Storage", [])
            if scopes and (len(scopes) != 1 or not re.fullmatch(r"[0-9a-f]{64}", scopes[0])):
                raise PermissionError
            if self.headers.get_content_type() != "application/json":
                raise ValueError("方案请求格式无效")
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 32768:
                raise ValueError("方案请求长度无效")
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise ValueError("方案请求格式无效")
            result = self.server.report_job.plan_request(data, scopes[0] if scopes else "")
        except PermissionError:
            status, result = 403, {"error": "账号状态已变化，请重新打开预测研究"}
        except ValueError as exc:
            status, result = 400, {"error": str(exc)}
        except Exception:
            LOGGER.exception("预测研究方案请求失败")
            status, result = 500, {"error": "读取或保存方案失败，请稍后重试"}
        self._send(json.dumps(result).encode(), "application/json; charset=utf-8", status)

    def _report_status(self, action=None, head=False):
        try:
            status = self.server.report_job.status(start=action == "start", retry=action == "retry",
                                                   refresh=action == "refresh")
        except (OSError, ValueError, RuntimeError):
            LOGGER.exception("读取回测报告状态失败")
            status = {"state": "error", "message": "读取回测报告失败"}
        self._send(json.dumps(status, ensure_ascii=False).encode(), "application/json; charset=utf-8", head=head)

    def _backtest(self, relative: str, head: bool):
        # Only the published report and its immutable assets, never the replay cache.
        chunk = REPORT_CHUNK.fullmatch(relative)
        if relative and not (REPORT_CSV.fullmatch(relative) or chunk):
            self.send_error(404)
            return
        job = self.server.report_job
        index = job.report if job else PROJECT_ROOT / "analysis_outputs" / "预测回测" / "回测报告.html"
        path = index.parent / relative if relative else index
        try:
            if path.resolve(strict=True) != path or not path.is_file():
                self.send_error(404)
                return
            stream = path.open("rb")
            if not relative:
                # Read the revision from the opened index, even during a concurrent refresh.
                marker = re.search(rb'<!--forecast-run \{"revision":"(\d{8}-\d{6}-[a-f0-9]{8})"', stream.read(1024))
                stream.seek(0)
                if marker:
                    online = index.parent / '批次' / marker[1].decode() / 'online.html'
                    if online.resolve() == online and online.is_file():
                        compact = online.open('rb')
                        stream.close()
                        stream = compact
        except FileNotFoundError:
            if relative:
                self.send_error(404)
                return
            if job and not head:
                self._send(job.waiting_page, "text/html; charset=utf-8", 202)
                return
            if not head:
                LOGGER.warning("未找到历史预测回测报告：%s", path)
            missing = ('<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
                       '<meta name="viewport" content="width=device-width,initial-scale=1">'
                       '<title>历史预测回测</title><body style="font:16px/1.6 system-ui;margin:2rem">'
                       '<p role="status">暂无历史预测回测报告</p>'
                       '<a href="../" target="_top">返回销量预测</a></body></html>')
            self._send(missing.encode("utf-8"), "text/html; charset=utf-8", 404, head)
            return
        except (OSError, RuntimeError):
            LOGGER.exception("读取预测回测文件失败：%s", path)
            self.send_error(404)
            return
        # A full report may exceed 40 MB. Pair the size with the opened file
        # so a concurrent report publication cannot change it during transfer.
        with stream:
            mime = "application/json" if chunk else "text/csv" if relative else "text/html"
            # Inject only into the response. The batch on disk stays shared and immutable.
            prefix = b""
            if not relative and (meta := self._storage_meta()):
                prefix = stream.read(1024).replace(b"<head>", b"<head>" + meta, 1)
            length = os.fstat(stream.fileno()).st_size - stream.tell() + len(prefix)
            self._headers(length, mime + "; charset=utf-8",
                          download=path.name if relative and not chunk else None)
            if not head:
                if prefix:
                    self.wfile.write(prefix)
                copyfileobj(stream, self.wfile, length=128 * 1024)

    def _respond(self, head=False):
        path = unquote(urlsplit(self.path).path)
        prefix = self.server.public_prefix
        # Accept both an intact public prefix and a prefix-stripping reverse proxy.
        if prefix != "/" and path == prefix.rstrip("/"):
            self.send_response(308)
            query = urlsplit(self.path).query
            self.send_header("Location", prefix.rstrip("/").rsplit("/", 1)[-1] + "/" + ("?" + query if query else ""))
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if prefix != "/" and path.startswith(prefix):
            path = "/" + path[len(prefix):]
        if path == "/backtest":
            query = urlsplit(self.path).query
            self.send_response(308)
            self.send_header("Location", "backtest/" + ("?" + query if query else ""))
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif path == "/api/backtest" and self.server.report_job:
            self._report_status(head=head)
        elif path.startswith("/backtest/"):
            self._backtest(path[len("/backtest/"):], head)
        elif path in ("/healthz", "/readyz"):
            state = self.server.monitor.status()
            ready = bool(state["revision"])
            healthy = ready and state["state"] not in {"error", "awaiting_publication"}
            data = json.dumps({"ok": True, "app": "sales-forecast-live",
                               "ready": ready, "state": state["state"], "public_prefix": prefix}).encode("utf-8")
            self._send(data, "application/json; charset=utf-8",
                       status=200 if path == "/healthz" or healthy else 503, head=head)
        elif path == "/api/imports" and self.server.imports:
            self._import_api(head)
        elif path == "/api/research":
            self.send_error(404)
        elif path in ("/", "/" + FORECAST_PAGE_NAME) and "study" in parse_qs(urlsplit(self.path).query):
            self.send_response(302)
            self.send_header("Location", "./?workspace=overview")
            self.end_headers()
        elif path == "/api/slices" and self.server.monitor.slices_dir is not None:
            folder = self.server.monitor.slices_dir
            days = sorted((p.stem for p in folder.glob("????-??-??.html")
                           if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", p.stem)), reverse=True)
            self._send(json.dumps(days).encode(), "application/json; charset=utf-8", head=head)
        elif path == "/api/status":
            status = self.server.monitor.status()
            if status["error"]:
                status["error"] = "后台读取或生成失败，详情见服务日志"
            if self.server.score_db:
                try:
                    revision = self.server.weight_revision()
                except (sqlite3.Error, OSError, ValueError):
                    LOGGER.exception("正式评分权重读取失败")
                    self.send_error(503, "Score settings unavailable")
                    return
                status = {**status, "weight_revision": revision, "weight_admin": bool(self._weight_admin())}
            if self.server.imports:
                status["import_revision"] = self.server.import_revision
            data = json.dumps({**status, "instance": self.server.instance_id},
                              ensure_ascii=False).encode("utf-8")
            self._send(data, "application/json; charset=utf-8", head=head)
        elif path == "/__forecast_live.js":
            self._send(CLIENT_PATH.read_bytes(), "text/javascript; charset=utf-8", head=head)
        elif path in ("/", "/" + FORECAST_PAGE_NAME):
            query = parse_qs(urlsplit(self.path).query)
            sandbox = query.get("sandbox") == ["1"]
            folder = self.server.monitor.slices_dir
            if sandbox and "replay" in query:
                if self.server.replay is None:
                    self.send_error(404)
                    return
                day = query["replay"][0]
                try:
                    if date.fromisoformat(day).isoformat() != day or day > date.today().isoformat():
                        raise ValueError
                except ValueError:
                    self.send_error(400)
                    return
                if not self.server.replay_lock.acquire(blocking=False):
                    self.send_error(503, "Sandbox replay busy")
                    return
                try:
                    content = self.server.replay(day)
                except (OSError, ValueError, RuntimeError):
                    LOGGER.exception("沙盒历史回算失败：%s", day)
                    content = None
                finally:
                    self.server.replay_lock.release()
                if not content:
                    self.send_error(503, "Historical forecast unavailable")
                    return
                self._send(content.replace(b"</head>", b'<meta name="forecast-slices" content="api/slices"></head>', 1),
                           "text/html; charset=utf-8", head=head)
                return
            if sandbox and "slice" in query:
                day = query["slice"][0]
                if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day) or folder is None:
                    self.send_error(404)
                    return
                try:
                    content = (folder / (day + ".html")).read_bytes()
                except FileNotFoundError:
                    self.send_error(404)
                    return
                metadata = (f'<meta name="forecast-slice-date" content="{day}">'
                            '<meta name="forecast-slices" content="api/slices"></head>').encode()
                self._send(content.replace(b"</head>", metadata, 1), "text/html; charset=utf-8", head=head)
                return
            content, revision = self.server.monitor.page()
            status = self.server.monitor.status()
            if content is None:
                message = {
                    "error": "销量预测生成失败，后台将自动重试。",
                    "awaiting_publication": CampaignNotPublished.message,
                }.get(status["state"], "正在生成销量预测…")
                waiting = (
                    '<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
                    '<meta name="viewport" content="width=device-width, initial-scale=1">'
                    '<title>销量预测</title><body style="margin:24px;font:14px system-ui;color:#34435a">'
                    f'<main role="status">{message}</main>'
                    '<script>setTimeout(()=>location.reload(),15000)</script></body></html>'
                ).encode("utf-8")
                self._send(waiting, "text/html; charset=utf-8", status=200, head=head)
                return
            if self.server.source_page:
                content = self.server.source_page.render(content, revision)
            if self.server.score_db:
                try:
                    settings = read_weights(self.server.score_db)
                except (sqlite3.Error, OSError, ValueError):
                    LOGGER.exception("正式评分权重读取失败")
                    self.send_error(503, "Score settings unavailable")
                    return
                encoded = escape(json.dumps(settings, separators=(",", ":")))
                admin = ' data-admin="1"' if not sandbox and self._weight_admin() else ''
                meta = f'<meta name="forecast-weights" content="{encoded}"{admin}>'
                content = content.replace(b"</head>", meta.encode() + b"</head>", 1)
            if folder is not None:
                content = content.replace(b"</head>", b'<meta name="forecast-slices" content="api/slices"></head>', 1)
            if sandbox:
                self._send(content, "text/html; charset=utf-8", head=head)
                return
            if self.server.imports:
                content = content.replace(b"</head>", b'<meta name="forecast-import-api" content="api/imports"></head>', 1)
            previous = ' data-previous-result="true"' if status["previous_result"] else ""
            client = (f'<script src="__forecast_live.js" data-revision="{revision}"'
                      f'{previous} defer></script>').encode("utf-8")
            content = content.replace(b"</body>", client + b"</body>") if b"</body>" in content else content + client
            self._send(content, "text/html; charset=utf-8", head=head)
        elif self.server.asset_dir and re.fullmatch(r"/forecast_assets/raw-[0-9a-f]{64}\.js", path):
            asset = self.server.asset_dir / Path(path).name
            if asset.is_file():
                self._send(asset.read_bytes(), "text/javascript; charset=utf-8", head=head)
            else:
                self.send_error(404)
        else:
            self.send_error(404)

    def log_message(self, format, *args):
        LOGGER.debug("HTTP %s", format % args)
