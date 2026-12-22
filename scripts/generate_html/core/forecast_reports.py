"""Project only the order measures used by the sales forecast into its summary.

Logical report labels remain compatible with existing source diagnostics. No
SQLite-derived Excel input is published or passed to a spreadsheet reader.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
import re
import sqlite3

from core.order_reports import catalog, iter_series, open_source


class SourceError(RuntimeError):
    """Leave the last good forecast in place when a source cannot be read."""


@dataclass(frozen=True)
class PublishedReport:
    database: Path
    name: str
    report_id: int
    revision: str

    @property
    def identity(self):
        return str(self.database), self.name, self.report_id, self.revision

    def read(self, *, subjects_only=False):
        """Pin the revision chosen at inventory time, even across WAL commits."""
        try:
            with open_source(self.database) as conn:
                record = (catalog(conn) or {}).get(self.name)
                if not record or (record["report_id"], record["revision"]) != (self.report_id, self.revision):
                    raise SourceError(f"订单报表已更新，请重新刷新：{self.name}")
                if subjects_only or record["kind"] in {"fee", "sku", "funnel"}:
                    rows = conn.execute("SELECT name FROM op2_series WHERE report_id=? ORDER BY sort_no,series_id",
                                        (self.report_id,)).fetchall()
                    if len(rows) != record["series_count"]:
                        raise SourceError(f"订单报表主体不完整：{self.name}")
                    return list(dict.fromkeys(r[0] for r in rows)), {}
                return _project(conn, record)
        except (sqlite3.Error, LookupError, ValueError, TypeError) as exc:
            raise SourceError(f"订单报表读取失败：{self.name}，{exc}") from exc

    def workbook_view(self):
        """Compatibility for the optional raw-source path, entirely in memory."""
        from openpyxl import Workbook
        from core.forecast_summary import SheetView, WorkbookView
        names, tables = self.read()
        book = Workbook()
        sheets = []
        for label, rows in tables.items():
            sheet = book.create_sheet()
            fill_rows(sheet, rows)
            sheets.append(SheetView(sheet, label))
        for name in names:
            sheets.append(SheetView(book.active, name))
        return WorkbookView(sheets)


def fill_rows(sheet, rows):
    """Write directly into the forecast's temporary in-memory calculation area."""
    for i, values in enumerate(rows, 1):
        for j, value in enumerate(values, 1):
            if value is None:
                continue
            cell = sheet.cell(i, j, value)
            if isinstance(value, str):
                cell.data_type = "s"


def _project(conn, record):
    names, tables = {}, {}
    kind = record["kind"]
    for series in iter_series(conn, record):
        name, grain = series["name"], series["grain"]
        names.setdefault(name, None)
        if series["scope"] not in {"generation", "combined"}:
            continue
        periods = [p for p in series["period"] if p["period_key"] not in {"total", "last28"}]
        if not periods:
            continue
        if kind.endswith("_mix") and (grain == "day" or grain == "week" and kind != "small_mix"):
            label = name + (" by天" if grain == "day" else " by周")
            rows = _mix(series, periods)
        elif kind == "launch" and grain in {"day", "hour"}:
            label = name + ("by天" if grain == "day" else "by时") + f"第{series['phase']}期"
            rows = _launch(series, periods)
        elif kind == "cancel" and grain in {"day", "hour"}:
            label = name + ("_日度退订" if grain == "day" else "_小订分时退订")
            rows = _cancel(series, periods)
        else:
            continue
        if label in tables:
            raise ValueError(f"预测来源不能区分同名序列：{label}")
        tables[label] = rows
    return list(names), tables


def _mix(series, periods):
    headers = []
    for period in periods:
        key = period["period_key"]
        if series["grain"] == "week":
            # The established forecasting engine uses short ISO week labels.
            if not re.fullmatch(r"20\d\d-W\d\d", key):
                raise ValueError(f"订单周格式无效：{key}")
            headers.append(key[2:].replace("-W", "WK"))
        else:
            headers.append(datetime.strptime(key, "%Y-%m-%d"))
    rows = [["指标", "统计类型", "分类", *headers]]
    counts = {(r["item_no"], r["period_no"]): r["quantity"] for r in series["mix"]}
    for item in series["mix_item"]:
        metric, role = item["dimension"], item["role"]
        if role != "kpi" and not (role == "option" and metric in {"版本", "版本中文名称", "版本名称", "动力"}):
            continue
        rows.append([metric, "数量", "数量" if role == "kpi" else item["label"],
                     *(counts.get((item["item_no"], p["period_no"])) for p in periods)])
    return rows


def _launch(series, periods):
    facts = {r["period_no"]: r for r in series["launch"]}
    rows = [["周期", *(p["period_key"] for p in periods)],
            ["时间", *(datetime.fromisoformat(p["start_at"]) for p in periods)]]
    for key, label in (("orders", "大定"), ("retained", "留存大定"), ("locked", "交车锁单"),
                       ("converted", "小订转大定"), ("direct", "直接大定")):
        for prefix, suffix in (("当日", ""), ("累计", "_cum")):
            rows.append([prefix + label + "数量",
                         *(facts.get(p["period_no"], {}).get(key + suffix) for p in periods)])
    return rows


def _cancel(series, periods):
    hourly = series["grain"] == "hour"
    rows = [["小订日期", "小订小时", "小订数", "总退订数"] if hourly else
            ["取消日期", "当日小订退", "累计小订退", "整体 - 小订退 %"]]
    facts = {r["period_no"]: r for r in series["cancel_" + series["grain"]]}
    for period in periods:
        r = facts.get(period["period_no"], {})
        stamp = datetime.fromisoformat(period["start_at"])
        if hourly:
            rows.append([stamp.date(), stamp.hour, r.get("small_orders"), r.get("cancelled")])
        else:
            # This forecast measures pre-order cancellations only, not total cancellations.
            rows.append([stamp.date(), r.get("small_cancel"), r.get("small_cancel_cum"),
                         r.get("small_cancel_rate")])
    return rows
