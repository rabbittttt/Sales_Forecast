"""Cheap change probes for the live service. The full scan decides what affects a forecast."""
from contextlib import closing
from datetime import date
import logging
import os
from pathlib import Path
import sqlite3
from zipfile import BadZipFile, ZipFile

from core.campaign_source import LEGACY_NAME, published_path
from core.data_paths import (FORECAST_SUMMARY_NAME, PROJECT_ROOT, forecast_reference_directory,
                             model_information_directory, subject_only_workbook)
from core.order_reports import catalog
from core.order_source import ORDER_FILES, database_path, family, mode
from core.score_weights import weights_path


def _stat(path):
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    # Windows DirEntry.stat can report a zero inode even after atomic replacement.
    inode = path.inode() if isinstance(path, os.DirEntry) and path.name.lower().endswith(".xlsx") else info.st_ino
    return info.st_mtime_ns, info.st_size, inode, info.st_ctime_ns


def database_stamp(path):
    """File identity for short-lived caches, including commits still in the WAL."""
    return _stat(path), _stat(Path(str(path) + "-wal"))


def _database(path, query):
    stamp = _stat(path)
    if stamp is None:
        return None
    # A WAL transaction can commit without touching the database file. Read
    # only the version/catalogue and release the handle before any rebuild.
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.1)) as db:
            if query is None:
                db.execute("BEGIN")
                return tuple(sorted((name, row["report_id"], row["revision"])
                                    for name, row in catalog(db).items()))
            return stamp, tuple(db.execute(query))
    except (sqlite3.Error, ValueError, TypeError, KeyError):
        return stamp, _stat(Path(str(path) + "-wal")), "busy"


def _directory(path, suffixes, *, skip_families=()):
    try:
        with os.scandir(path) as entries:
            return sorted((entry.name, _stat(entry)) for entry in entries
                          if not entry.name.startswith((".", "~$"))
                          and not (skip_families and family(entry.name) in skip_families)
                          and entry.name not in (FORECAST_SUMMARY_NAME, LEGACY_NAME)
                          and entry.name.lower().endswith(suffixes))
    except FileNotFoundError:
        return []


class InputProbe:
    """Monitor source locations, not generated copies of database workbooks."""
    def __init__(self, orders, artifacts, project=PROJECT_ROOT):
        self.orders = orders.resolve()
        self.folders = sorted({self.orders, forecast_reference_directory(project).resolve(),
                               model_information_directory(project).resolve()})
        self.artifacts = artifacts
        self.order_db = database_path(orders)
        self.campaigns = published_path(project)
        self.weights = weights_path(project)
        self.root = project / "scripts" / "generate_html"

    def __call__(self):
        campaign = (_stat(self.campaigns) if self.campaigns.suffix.lower() == ".json" else
                    _database(self.campaigns, "SELECT published_revision FROM draft WHERE id=1"))
        orders = None
        selected = mode()
        if selected != "excel":
            orders = _database(self.order_db, None)
        if selected == "database":
            skip_families = set(ORDER_FILES)
        elif selected == "auto" and orders and orders[-1] != "busy":
            skip_families = {name for name, _, _ in orders}
        else:
            skip_families = ()
        try:
            config = (self.root / "config.json").read_bytes()
        except FileNotFoundError:
            config = None
        return (date.today(), config, campaign, orders,
                _database(self.weights, "SELECT MAX(revision) FROM weights"),
                [_directory(root, ".xlsx", skip_families=skip_families if root == self.orders else ())
                 for root in self.folders],
                [_stat(path) for path in self.artifacts],
                _stat(self.root.parents[1] / "requirements.txt"),
                [_directory(self.root / name, ".py") for name in ("", "core", "modules", "tools")],
                _directory(self.root / "templates", (".js", ".html", ".css", ".svg")))


def check_workbooks(snapshot, previous):
    """Check the ZIP directory on changed files before the generator reads them."""
    known = set(previous.files) if previous and previous.identities == snapshot.identities else set()
    for fact in snapshot.files:
        name, size, stamp = fact
        if fact in known or not name.lower().endswith(".xlsx"):
            continue
        try:
            with ZipFile(name) as book:
                book.getinfo("xl/workbook.xml")
        except (BadZipFile, KeyError) as exc:
            if not subject_only_workbook(Path(name).name):
                raise OSError(f"工作簿未写完整或格式异常：{Path(name).name}") from exc
            # Keep its fingerprint so completing the file wakes the monitor.
            logging.getLogger(__name__).warning("车型识别辅助表未写完整或格式异常：%s（%d 字节），继续校验销量输入", Path(name).name, size)
        info = Path(name).stat()
        if (info.st_size, info.st_mtime_ns) != (size, stamp):
            raise OSError(f"工作簿仍在写入：{Path(name).name}")
