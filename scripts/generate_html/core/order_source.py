"""Select read-only contract 2.0 reports or explicitly requested Excel inputs."""
from __future__ import annotations

import os
from pathlib import Path
import re
import sqlite3

from core.forecast_reports import PublishedReport, SourceError
from core.order_reports import catalog, open_source

ORDER_FILES = tuple(f"鸿蒙智行{name}.xlsx" for name in (
    "小订选配比例分析", "大定选配比例分析", "锁单选配比例分析", "小订退订分析",
    "选配金统计", "首销期订单节奏", "SKU收敛度报告", "订单7级转化报表",
))
_NAMES = {name.casefold(): name for name in ORDER_FILES}
_NAMES["鸿蒙智行首销订单节奏.xlsx"] = ORDER_FILES[5]
_NAMES.update({key.removeprefix("鸿蒙智行"): value for key, value in _NAMES.items()})


def mode():
    value = os.getenv("ORDER_SOURCE_MODE", "").strip().lower() or "auto"
    if value == "sqlite":  # Existing installations use this spelling for strict mode.
        return "database"
    if value not in ("database", "auto", "excel"):
        raise SourceError("ORDER_SOURCE_MODE 必须是 database、excel 或 auto（sqlite 等同 database）")
    return value


def summary_excel(path):
    """Only Excel mode binds a published SQLite edition to an XLSX file."""
    return path if mode() == "excel" else None


def database_path(directory):
    base = Path(directory).resolve().parent.parent
    configured = os.getenv("ORDER_PREPROCESS_DB", "").strip()
    if configured:
        return (base / Path(configured).expanduser()).resolve()
    return base / "database" / "order-preprocess" / "order-preprocess.sqlite3"


def family(name):
    return _NAMES.get(re.sub(r"_[0-9]{4}(?:-[0-9]{4})?(?=\.xlsx$)", "", name.casefold()))


def is_order_file(name):
    return family(name) is not None


def missing_names(paths, required=ORDER_FILES):
    """Archives never satisfy a request for a current workbook."""
    found = {_NAMES.get(Path(path).name.casefold()) for path in paths}
    return [key for key in required if key not in found]


def resolve_files(directory, *, required=(), only=None):
    """Pin current reports. Default auto mode fills absent families from Excel."""
    directory = Path(directory)
    selected = mode()
    families = set(ORDER_FILES if only is None else only)
    files = {}
    try:
        # Auxiliary workbooks are independent of the order report source.
        if selected != "database" or only is None:
            try:
                paths = list(directory.iterdir())
            except FileNotFoundError:
                paths = []
            files = {p.name.casefold(): p for p in paths
                     if not p.name.startswith("~$") and p.suffix.lower() == ".xlsx"
                     and (selected != "database" or not is_order_file(p.name)) and p.is_file()}
        if selected != "excel":
            db = database_path(directory)
            try:
                db.stat()
            except FileNotFoundError:
                if selected == "database":
                    raise SourceError("缺数据：未找到订单预处理库 order-preprocess.sqlite3") from None
            else:
                with open_source(db) as conn:
                    current = catalog(conn)
                if selected == "database" and (missing := missing_names(current, required)):
                    raise SourceError("缺数据：" + "、".join(missing))
                # A published report owns its history, including aliases and archived years.
                covered = families.intersection(current)
                files = {k: p for k, p in files.items() if family(k) not in covered}
                for name in covered:
                    row = current[name]
                    files[name.casefold()] = PublishedReport(db, name, row["report_id"], row["revision"])
        return sorted(files.values(), key=lambda p: p.name)
    except SourceError:
        raise
    except ValueError as exc:
        raise SourceError(f"订单预处理数据读取失败：{exc}") from exc
    except (OSError, sqlite3.Error, KeyError, TypeError, OverflowError) as exc:
        raise SourceError(f"订单预处理数据读取失败，请稍后重试（{type(exc).__name__}）") from exc
