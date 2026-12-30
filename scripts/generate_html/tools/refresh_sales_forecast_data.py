from __future__ import annotations

import argparse
import hashlib
import json
from copy import copy
from contextlib import ExitStack
import logging
import os
import re
import shutil
import sqlite3
import sys
import unicodedata
import math
from collections import defaultdict
from datetime import date, datetime, timedelta
from pathlib import Path
from time import perf_counter
from typing import Any, Iterable
from uuid import uuid4
from zipfile import BadZipFile
from zlib import error as ZlibError

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter


LOGGER = logging.getLogger("sales_forecast_refresh")
ROOT = Path(__file__).resolve().parent
GENERATE_HTML_ROOT = ROOT.parent
if str(GENERATE_HTML_ROOT) not in sys.path:
    sys.path.insert(0, str(GENERATE_HTML_ROOT))

from core.forecast_calendar import _as_date, has_flat_sales_metrics
from core.forecast_diagnostics import EditionMixLog, PriorityLog
from core.forecast_headers import (
    HeaderScan, InputFormatError, MissingProgressSheet, PROGRESS_SPECS, SUMMARY_HEADER_ALIASES, canonical_header,
    day_number, find_header_row, find_progress_sheet, find_summary_sheet, header_key,
    row_headers, scan_header_rows, workbook_header_index, launch_end_value,
)
from core.model_identity import has_reservation, model_key, usable_attribute, stage_records, stage_name, resolve_stage_identity, generation_records, FORECAST_SOURCE_PATH
from core.forecast_summary import CANCEL_RATE, CANCEL_TOTAL, SUMMARY_NAME, INDEX_SHEET, GUIDE_SHEET, DAILY_SHEET, WEEKLY_SHEET, D12_SHEET, D12_HEADERS, public_forecast_tables, summary_scope, summary_quality, table_records, iso_day
from core.forecast_summary import GROSS_DAILY_SHEET, GROSS_PROGRESS_SHEET, LAUNCH_CANCEL_SHEET, LAUNCH_CANCEL_DAILY_SHEET, SMALL_CANCEL_SHEET, SMALL_CANCEL_DAILY_SHEET
from core.forecast_summary import PUBLIC_SHEET_ORDER, SMALL_HOURLY_SHEET, LAUNCH_HOURLY_SHEET, calendar_day
from core.excel import WorkbookItem, _source_date_range, grain_from_sheet, load_data_workbook, compact_diagnostic_ranges, reset_conflict_diagnostics
from core.campaign_source import (campaign_sheet_names, campaign_batch, check_current_edition,
                                  edition_signature, is_edition, open_source, published_path)
from core.order_source import summary_excel
from core.summary_temp import cleanup_stale_refreshes, publication_lock, stage_excel
from core.discovery import subjects_from_sources
from core.forecast_reports import PublishedReport, fill_rows
from core.forecast_summary import visible_target_names
from core.data_paths import (ORDER_FILE_KEYWORDS, forecast_source_files, orders_input_directory, model_information_directory,
                             forecast_summary_path, forecast_database_path, excel_cache_directory, assert_output_is_private,
                             assert_summary_output, subject_only_workbook)

CODE_ROOT = GENERATE_HTML_ROOT.parent
PROJECT_ROOT = CODE_ROOT.parent if CODE_ROOT.name.lower() == "scripts" else CODE_ROOT
FORECAST_INPUT_ROOT = model_information_directory(PROJECT_ROOT)
DEFAULT_SOURCE = FORECAST_SOURCE_PATH
DEFAULT_ORDERS = orders_input_directory(PROJECT_ROOT)
DEFAULT_OUTPUT = forecast_summary_path(PROJECT_ROOT)
DEFAULT_MAPPING = DEFAULT_SOURCE
LEGACY_MAPPINGS = (
    FORECAST_INPUT_ROOT / "传播代际名映射.xlsx",
    FORECAST_INPUT_ROOT / "车型代际映射.xlsx",
)
REFRESH_CODE_DEPENDENCIES = (
    Path(__file__).resolve(),
    GENERATE_HTML_ROOT / "core" / "campaign_source.py",
    GENERATE_HTML_ROOT / "core" / "model_identity.py",
    GENERATE_HTML_ROOT / "core" / "data_paths.py",
    GENERATE_HTML_ROOT / "core" / "order_source.py",
    GENERATE_HTML_ROOT / "core" / "order_reports.py",
    GENERATE_HTML_ROOT / "core" / "forecast_reports.py",
    GENERATE_HTML_ROOT / "core" / "forecast_summary.py",
    GENERATE_HTML_ROOT / "core" / "forecast_diagnostics.py",
    GENERATE_HTML_ROOT / "core" / "excel.py",
    GENERATE_HTML_ROOT / "core" / "china_calendar.py",
    GENERATE_HTML_ROOT / "core" / "forecast_calendar.py",
    GENERATE_HTML_ROOT / "core" / "forecast_headers.py",
    GENERATE_HTML_ROOT / "modules" / "sales_forecast.py",
)

BLUE = "1677FF"
BLUE_DARK = "0F4C9A"
BLUE_LIGHT = "EAF4FF"
GRID = "D9E2EC"
TEXT = "243B53"
MUTED = "627D98"
WHITE = "FFFFFF"
PERCENT_FIELDS = {
    "小订转化率", "直接大定占比", "退订率", "字段完整度", "口径一致性", "留存大定率", "大定到锁单率",
} | {header for header in D12_HEADERS if "/" in header or header.endswith("率")}

# Reuse immutable openpyxl style objects instead of allocating and hashing a
# new Font/Fill/Border/Alignment for every generated cell.
_THIN_SIDE = Side(style="thin", color=GRID)
_HEADER_FILL = PatternFill("solid", fgColor=BLUE)
_HEADER_FONT = Font(name="微软雅黑", size=10, bold=True, color=WHITE)
_HEADER_ALIGNMENT = Alignment(horizontal="center", vertical="center", wrap_text=True)
_HEADER_BORDER = Border(bottom=Side(style="medium", color=BLUE_DARK))
_BODY_FONT = Font(name="微软雅黑", size=10, color=TEXT)
_BODY_ALIGNMENT = Alignment(vertical="center", wrap_text=False)
_WRAPPED_ALIGNMENT = Alignment(vertical="center", wrap_text=True)
_BODY_BORDER = Border(bottom=_THIN_SIDE)
_EVEN_FILL = PatternFill("solid", fgColor="F8FBFF")

def normalize(value: Any) -> str:
    return model_key(value)


def as_number(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def optional_reference_quantity(value: Any) -> int | None:
    """Read a maintained count with the same rules as exported daily counts."""
    from modules.sales_forecast import _optional_count
    try:
        return _optional_count([value], 0)
    except OverflowError:
        return None


def optional_reference_rate(value: Any) -> float | None:
    """Keep an independently maintained rate only when it is finite and valid."""
    if isinstance(value, bool):
        return None
    number = as_number(value, float("nan"))
    return number if math.isfinite(number) and 0 <= number <= 1 else None


REFERENCE_QUANTITY_FIELDS = ("总小订", "小订转大定量", "大定量", "直接大定量", "小订后退定",
                             "首销期留存大定", "首销期锁单", "首销期天数")
REFERENCE_RATE_FIELDS = ("小订转化率", "直接大定占比", "小订后退定占比", "留存大定率",
                        "留存大定到锁单率", "大定到锁单率")


def normalize_reference_sheet(sheet) -> None:
    """Normalize only maintained numeric cells in an imported, temporary roster."""
    identities = {"车型", "历史传播名", "历史车型名", "订单分析代际名"}
    header = next(((number, labels) for number, labels, _ in scan_header_rows(sheet)
                   if identities.intersection(labels)
                   and (set(REFERENCE_QUANTITY_FIELDS) | set(REFERENCE_RATE_FIELDS)).intersection(labels)), None)
    if header is None:
        return
    row_number, headers = header
    parsers = {index: optional_reference_quantity if name in REFERENCE_QUANTITY_FIELDS
               else optional_reference_rate
               for index, name in enumerate(headers)
               if name in REFERENCE_QUANTITY_FIELDS or name in REFERENCE_RATE_FIELDS}
    model_column = next(index for index, name in enumerate(headers) if name in identities)
    for cells in sheet.iter_rows(min_row=row_number+1):
        if canonical_header(cells[model_column].value) in identities:
            break
        for index, parser in parsers.items():
            cells[index].value = parser(cells[index].value)


def safe_div(numerator: Any, denominator: Any) -> float | None:
    if numerator in (None, ""):
        return None
    denominator_value = as_number(denominator)
    if not denominator_value:
        return None
    return as_number(numerator) / denominator_value


def valid_rate(value: Any) -> bool:
    number = as_number(value, float("nan"))
    return number == number and 0 <= number <= 1


def close_count(left: Any, right: Any, relative_tolerance: float = 0.002, absolute_tolerance: float = 5.0) -> bool:
    left_value, right_value = as_number(left), as_number(right)
    return abs(left_value - right_value) <= max(absolute_tolerance, max(abs(left_value), abs(right_value)) * relative_tolerance)


def day_structure_quality(small: Any, direct: Any, gross: Any, label: str) -> tuple[bool, str]:
    small_value, direct_value, gross_value = as_number(small), as_number(direct), as_number(gross)
    if gross_value <= 0:
        return False, f"{label}总大定缺失或为0"
    if small_value < 0 or direct_value < 0:
        return False, f"{label}订单来源出现负数"
    if small_value > gross_value * 1.02 or direct_value > gross_value * 1.02:
        return False, f"{label}单项订单来源高于总大定"
    if not close_count(small_value + direct_value, gross_value):
        return False, f"{label}小转大+直接大定与总大定不一致"
    return True, ""


def weekday_name(value: Any) -> str:
    if isinstance(value, datetime):
        value = value.date()
    if isinstance(value, date):
        return ("周一", "周二", "周三", "周四", "周五", "周六", "周日")[value.weekday()]
    return "未维护"


def brand_of(model: str) -> str:
    return next((brand for brand in ("问界", "智界", "享界", "尊界", "尚界") if brand in model), "")


def source_models(source: Path) -> list[str]:
    return [str(record["车型"]).strip() for record in cached_summary(source)]


def style_sheet(sheet, percent_headers: set[str] | None = None) -> None:
    percent_headers = percent_headers or set()
    # Register identical style combinations once per sheet, rather than hashing
    # Font/Border/Alignment objects for every cell. Include the original style so
    # custom formats/protection/odd-row fills survive; copy arrays on assignment
    # because later callers may change one cell's format or wrapping independently.
    styles = {}

    def apply_style(cell, *, header=False, number_format=None):
        even = not header and cell.row % 2 == 0
        key = (tuple(cell._style or ()), header, even, number_format)
        if key in styles:
            cell._style = copy(styles[key])
            return
        cell.font = _HEADER_FONT if header else _BODY_FONT
        cell.alignment = _HEADER_ALIGNMENT if header else _BODY_ALIGNMENT
        cell.border = _HEADER_BORDER if header else _BODY_BORDER
        if header or even:
            cell.fill = _HEADER_FILL if header else _EVEN_FILL
        if number_format is not None:
            cell.number_format = number_format
        styles[key] = copy(cell._style)

    for cell in sheet[1]:
        apply_style(cell, header=True)
    sheet.row_dimensions[1].height = 30
    headers = [str(cell.value or "") for cell in sheet[1]]
    for row in sheet.iter_rows(min_row=2):
        for cell in row:
            number_format = None
            if headers[cell.column - 1] in percent_headers:
                number_format = "0.0%"
            elif isinstance(cell.value, datetime):
                number_format = "yyyy-mm-dd hh:mm" if any((cell.value.hour, cell.value.minute, cell.value.second)) else "yyyy-mm-dd"
            elif isinstance(cell.value, (int, float)):
                number_format = "#,##0.00" if not float(cell.value).is_integer() else "#,##0"
            apply_style(cell, number_format=number_format)
    sheet.freeze_panes = "A2"
    sheet.auto_filter.ref = sheet.dimensions
    sheet.sheet_view.showGridLines = False
    for column in range(1, sheet.max_column + 1):
        header = headers[column - 1]
        if column == 1:
            width = 27
        elif header in {"代际名", "映射依据", "来源URL", "人工备注", "参数来源", "数据来源", "读取/计算规则", "内容"}:
            width = 30
        elif re.fullmatch(r"D\d+", header):
            width = 10
        else:
            width = min(max(len(header) * 1.7 + 3, 12), 20)
        sheet.column_dimensions[get_column_letter(column)].width = width


def add_table(sheet, name: str) -> None:
    # Microsoft 365 repairs/removes Table parts generated by the current
    # workbook toolchain. These workbooks do not use structured references, so
    # retain the styled range and worksheet AutoFilter without an Excel Table.
    return


def build_mapping_workbook(path: Path, models: Iterable[str]) -> None:
    path = assert_output_is_private(path)
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "车型基本信息"
    headers = [
        "历史传播名", "订单分析代际名", "品牌", "原始表简称/别名",
        "产品档位", "能源类型", "发布类型", "小订发布时段", "首销发布时段",
        "映射状态", "映射依据", "来源URL", "人工备注",
    ]
    sheet.append(headers)
    for model in models:
        sheet.append([
            model, "", brand_of(model), "",
            "待维护", "待维护", "待维护", "待维护", "待维护",
            "待人工确认", "待人工维护传播名—代际名映射", "", "",
        ])
    style_sheet(sheet)
    add_table(sheet, "VehicleMasterData")
    notes = workbook.create_sheet("使用说明")
    notes.append(["项目", "说明"])
    notes.append(["用途", "连接历史文件中的传播名与订单分析中的代际名；刷新二次处理文件及网页匹配都会读取本文件。"])
    notes.append(["唯一键", "历史传播名必须唯一；多个历史传播名可以映射到同一个订单分析代际名。"])
    notes.append(["别名", "原始表简称/别名用竖线 | 分隔，用于匹配进度表里的简称。"])
    notes.append(["车型属性", "产品档位、能源类型、发布类型、小订发布时段、首销发布时段与映射维护在同一行；两个时段独立填写上午/下午/晚上，留空时汇总按该阶段D1首个正数订单小时补齐开始小时及发布时段并注明来源（0–11时上午、12–18时下午、19–23时晚上），网页默认直接读取；没有正数分时不猜测。两个阶段不互相借用，也不读取旧发布时段。修改后重新运行刷新脚本即可生效。"])
    notes.append(["重名处理", "发现重复历史传播名或同一简称命中多行时，脚本打印警告并拒绝静默覆盖。"])
    notes.append(["初始来源", "仅从原始文件提取历史传播名和品牌；代际映射及车型属性均需人工维护。"])
    style_sheet(notes)
    add_table(notes, "MappingNotes")
    workbook.save(path)
    workbook.close()


def ensure_mapping(path: Path, source: Path) -> None:
    if path.exists():
        return
    raise FileNotFoundError(f"车型映射输入不存在：{path}；请在共享输入中维护，预测程序不会自动创建或改写输入文件")


def load_mapping(path: Path) -> tuple[dict[str, dict[str, Any]], dict[str, set[str]]]:
    modern = stage_records(path)
    if modern:
        from modules.sales_forecast import _maintained_alias_keys
        mapping = {normalize(stage_name(r)): r for r in modern}
        if len(mapping) != len(modern):
            raise InputFormatError("代际名＋二级代际名重复，请核对整理表首个Sheet")
        # Match progress rows using the same year spellings as the daily orders.
        # Keep exact keys private to their event, even if both spellings are listed.
        owners = defaultdict(set)
        for key, record in mapping.items():
            for alias in _maintained_alias_keys(stage_name(record)):
                owners[alias].add(key)
        aliases = {key: {key} for key in mapping}
        for alias, keys in owners.items():
            if len(keys) == 1 and alias not in mapping:
                aliases[next(iter(keys))].add(alias)
        return mapping, aliases
    workbook = open_source(path, read_only=True, data_only=True)
    try:
        mapping_sheet = next((name for name in ("车型基本信息", "传播名代际映射", "车型代际映射") if name in workbook.sheetnames), "")
        if not mapping_sheet:
            raise ValueError(f"{path.name} 缺少 Sheet：车型基本信息（也未找到兼容的旧映射 Sheet）")
        sheet = workbook[mapping_sheet]
        headers = [str(cell.value or "").strip() for cell in sheet[1]]
        mapping: dict[str, dict[str, Any]] = {}
        aliases: dict[str, set[str]] = defaultdict(set)
        for row_number, values in enumerate(sheet.iter_rows(min_row=2, values_only=True), 2):
            record = dict(zip(headers, values))
            model = str(record.get("历史传播名") or record.get("历史车型名") or "").strip()
            generation = str(record.get("订单分析代际名") or "").strip()
            if not model:
                continue
            key = normalize(model)
            if key in mapping:
                LOGGER.error("映射重名：第%d行历史传播名与已有行重复：%s", row_number, model)
                raise ValueError(f"映射文件存在重复历史传播名：{model}")
            if not generation:
                LOGGER.warning("映射为空：%s 尚未填写订单分析代际名", model)
            record["历史传播名"] = model
            record["订单分析代际名"] = generation
            mapping[key] = record
            aliases[key].add(key)
            for alias in str(record.get("原始表简称/别名") or "").split("|"):
                alias_key = normalize(alias)
                if alias_key:
                    aliases[key].add(alias_key)
        # 兼容旧版双 Sheet：映射主表缺少车型属性列时，从“车型属性”补入同一条记录。
        if "车型属性" in workbook.sheetnames:
            property_sheet = workbook["车型属性"]
            property_headers = [str(cell.value or "").strip() for cell in property_sheet[1]]
            legacy_properties: dict[str, dict[str, Any]] = {}
            for values in property_sheet.iter_rows(min_row=2, values_only=True):
                property_record = dict(zip(property_headers, values))
                property_model = str(
                    property_record.get("历史传播名")
                    or property_record.get("传播名")
                    or property_record.get("车型")
                    or ""
                ).strip()
                if property_model:
                    legacy_properties[normalize(property_model)] = property_record
            for history_key, record in mapping.items():
                property_record = legacy_properties.get(history_key) or legacy_properties.get(normalize(record.get("订单分析代际名"))) or {}
                for field in ("产品档位", "能源类型", "发布类型", "小订发布时段", "首销发布时段"):
                    if not str(record.get(field) or "").strip() and str(property_record.get(field) or "").strip():
                        record[field] = property_record[field]
        reverse: dict[str, list[str]] = defaultdict(list)
        for model_key, alias_keys in aliases.items():
            for alias_key in alias_keys:
                reverse[alias_key].append(model_key)
        conflicts = {alias: keys for alias, keys in reverse.items() if len(keys) > 1}
        for alias, keys in conflicts.items():
            LOGGER.warning("别名冲突：%s 同时对应 %s；脚本不会用该别名自动匹配", alias, "、".join(mapping[key]["历史传播名"] for key in keys))
        generation_groups: dict[str, list[str]] = defaultdict(list)
        for history_key, record in mapping.items():
            generation_key = normalize(record.get("订单分析代际名"))
            if generation_key:
                generation_groups[generation_key].append(history_key)
        for generation_key, history_keys in generation_groups.items():
            if len(history_keys) == 1:
                history_key = history_keys[0]
                aliases[history_key].add(generation_key)
                aliases[generation_key].update(aliases[history_key])
        return mapping, aliases
    finally:
        workbook.close()


def read_summary(workbook, header_index: dict[str, HeaderScan]) -> list[dict[str, Any]]:
    sheet, header_row, headers = find_summary_sheet(workbook, header_index)
    result = []
    blank_rows = 0
    seen_models: dict[str, int] = {}
    rows = sheet.iter_rows(min_row=header_row, values_only=True)
    # The discovery scan canonicalizes these columns to the same legacy name;
    # retain each source header until the per-row explicit cutoff is selected.
    end_indices = {header_key(label): i for i, label in enumerate(next(rows))
                   if canonical_header(label) == "小转大结束日期"}
    for row_number, values in enumerate(rows, header_row + 1):
        record = dict(zip(headers, values))
        record["小转大结束日期"] = launch_end_value({
            name: values[index] for name, index in end_indices.items() if index < len(values)
        })
        primary = str(record.get("车型") or "").strip()
        model = str(record.get("二级代际名") or primary).strip()
        record["代际名"] = primary
        if not model:
            blank_rows += 1
            if result and blank_rows >= 5:
                break
            continue
        blank_rows = 0
        if canonical_header(model) == "车型":
            break
        key = normalize(model)
        if key in seen_models:
            raise InputFormatError(f"汇总表传播名重名：{model} 同时出现在第{seen_models[key]}行和第{row_number}行")
        seen_models[key] = row_number
        record["车型"] = model
        result.append(record)
    if not result:
        raise InputFormatError(f"汇总表“{sheet.title}”第{header_row}行之后没有读取到传播名数据")
    LOGGER.debug("传播名汇总读取完成：%d个传播名", len(result))
    return result


def cached_summary(source: Path) -> list[dict[str, Any]]:
    """Compatibility entry point used when creating a missing mapping file."""
    workbook = open_source(source, read_only=True, data_only=True)
    try:
        header_index = workbook_header_index(workbook)
        return read_summary(workbook, header_index)
    finally:
        workbook.close()


def extract_quantity_table(
    workbook,
    header_index: dict[str, HeaderScan],
    role: str,
    *,
    allow_empty: bool = False,
    stages: list[dict[str, Any]] | None = None,
) -> tuple[dict[str, list[Any]], int, str, int]:
    from modules.sales_forecast import _optional_count
    sheet, header_row, headers, day_column_pairs = find_progress_sheet(workbook, role, header_index)
    model_column = headers.index("车型")
    # 缺失的中间天数保留空列，防止D1、D3被误当成连续两天。
    day_count = max(number for _, number in day_column_pairs)
    day_columns = {number: index for index, number in day_column_pairs}
    if len(day_columns) != len(day_column_pairs):
        duplicates = sorted(number for number in day_columns if sum(item[1] == number for item in day_column_pairs) > 1)
        raise InputFormatError(f"{sheet.title}第{header_row}行存在重复天数列：{','.join(f'D{n}' for n in duplicates)}")
    missing_days = [number for number in range(1, day_count + 1) if number not in day_columns]
    if missing_days:
        LOGGER.warning("%s缺少%s列，对应日期按字段优先级补缺，所有来源均无有效日量时留空",
                       sheet.title, compact_diagnostic_ranges(f"D{n}" for n in missing_days))
    result: dict[str, list[Any]] = {}
    for row_number, values in enumerate(sheet.iter_rows(min_row=header_row + 1, values_only=True), header_row + 1):
        model_value = values[model_column] if model_column < len(values) else None
        if canonical_header(model_value) == "车型":
            break  # A repeated quantity/ratio header is not a campaign row.
        record = dict(zip(headers, values))
        model = str(record.get("二级代际名") or model_value or "").strip()
        if not (stages is not None and record.get("二级代际名")):
            roster = stages if stages is not None else generation_records()
            model = resolve_stage_identity(model, roster, record.get("开始大定日期")) or model
        has_day_value = any(index < len(values) and values[index] not in (None, "") for index in day_columns.values())
        if not model and allow_empty and has_day_value:
            raise InputFormatError(f"{sheet.title}第{row_number}行有数据但传播名为空")
        if not model and not has_day_value:
            continue
        if canonical_header(model) == "车型":
            break
        if not model:
            LOGGER.warning("%s第%d行有D列数据但传播名为空，已跳过", sheet.title, row_number)
            continue
        key = normalize(model)
        if any(normalize(existing) == key for existing in result):
            raise InputFormatError(f"{sheet.title}首个数量表传播名重名：{model}（第{row_number}行）")
        result[model] = [
            _optional_count(values, day_columns[number]) if number in day_columns else None
            for number in range(1, day_count + 1)
        ]
    if not result and not allow_empty:
        raise InputFormatError(f"{sheet.title}第{header_row}行识别为表头，但首个数量表没有传播名数据")
    return result, day_count, sheet.title, header_row


def extract_first_quantity_table(source: Path, role: str) -> tuple[dict[str, list[Any]], int, str, int]:
    """Compatibility entry point for tests and direct callers."""
    workbook = open_source(source, read_only=True, data_only=True)
    try:
        header_index = workbook_header_index(workbook)
        return extract_quantity_table(workbook, header_index, role, allow_empty=is_edition(source))
    finally:
        workbook.close()


def curve_for(
    model: str,
    source_curves: dict[str, list[Any]],
    mapping: dict[str, dict[str, Any]],
    aliases: dict[str, set[str]],
    metric_label: str,
) -> list[Any]:
    model_key = normalize(model)
    exact = [(name, curve) for name, curve in source_curves.items() if normalize(name) == model_key]
    matching_groups = [
        alias_keys for history_key, alias_keys in aliases.items()
        if history_key in mapping and model_key in alias_keys
    ]
    alias_keys = aliases.get(model_key) or (matching_groups[0] if len(matching_groups) == 1 else {model_key})
    matched = exact + [(name, curve) for name, curve in source_curves.items()
                       if normalize(name) in alias_keys and normalize(name) != model_key]
    if len(matched) == 1:
        return matched[0][1]
    if len(matched) > 1:
        # Only explicitly maintained aliases reach this branch. Preserve each
        # known day, keeping source order for conflicting nonblank values.
        result = []
        for index in range(max(len(curve) for _, curve in matched)):
            values = [curve[index] for _, curve in matched if index < len(curve) and curve[index] not in (None, "")]
            result.append(values[0] if values else None)
            if values and any(value != values[0] for value in values[1:]):
                detail = "；".join(f"{name}={curve[index]}" for name, curve in matched
                                  if index < len(curve) and curve[index] not in (None, ""))
                LOGGER.warning("%s别名曲线冲突：%s | D%d | %s | 处理=逐日保留首个非空值",
                               metric_label, model, index + 1, detail)
        return result
    else:
        LOGGER.debug("[初读整理表] %s曲线未匹配：%s；最终缺项在多来源汇总完成后校验", metric_label, model)
    return []


def pad_curve(values: list[Any], day_count: int) -> list[Any]:
    return [values[index] if index < len(values) else None for index in range(day_count)]


def cumulative(values: list[Any], denominator: Any | None = None) -> list[float | None]:
    """Only complete observed prefixes have a known cumulative value.

    A blank is unknown, including future days; explicit zero remains observed.
    After an internal gap, the cumulative total cannot be recovered by summing
    the later values alone.
    """
    running = 0.0
    complete = True
    result: list[float | None] = []
    for value in values:
        if value in (None, ""):
            complete = False
        if complete:
            running += as_number(value)
            result.append(safe_div(running, denominator) if denominator is not None else running)
        else:
            result.append(None)
    return result


def combine_daily(left: list[Any], right: list[Any]) -> list[float | None]:
    result = []
    for left_value, right_value in zip(left, right):
        if left_value in (None, "") or right_value in (None, ""):
            result.append(None)
        else:
            result.append(as_number(left_value) + as_number(right_value))
    return result


def write_rows(workbook: Workbook, name: str, headers: list[str], rows: list[list[Any]], table_name: str, percent_headers: set[str] | None = None) -> None:
    sheet = workbook.create_sheet(name)
    sheet.append(headers)
    for row in rows:
        sheet.append(row)
    style_sheet(sheet, percent_headers)
    add_table(sheet, table_name)


def mapping_record_for(
    model: str,
    mapping: dict[str, dict[str, Any]],
    aliases: dict[str, set[str]] | None = None,
) -> dict[str, Any]:
    model_key = normalize(model)
    exact = mapping.get(model_key)
    if exact:
        return exact
    by_generation = [record for record in mapping.values() if normalize(record.get("订单分析代际名")) == model_key]
    if len(by_generation) == 1:
        return by_generation[0]
    by_alias = [record for key, record in mapping.items() if model_key in (aliases or {}).get(key, set())]
    return by_alias[0] if len(by_alias) == 1 else {}


def build_secondary(source: Path, output: Path, mapping_path: Path, orders_dir: Path | None = None, as_of_date: str = "") -> None:
    output = assert_summary_output(output)
    if output in {source.resolve(), mapping_path.resolve()}:
        raise ValueError(f"汇总输出不能覆盖来源文件：{output}")
    database = paired_database(source, output, mapping_path)
    with campaign_batch(source), ExitStack() as resources:
        _build_secondary(source, output, mapping_path, orders_dir, as_of_date, database, resources)


def paired_database(source, output, mapping):
    shared = output.resolve() == forecast_summary_path(PROJECT_ROOT)
    if not shared and output.resolve().suffix.lower() != ".sqlite3":
        return None
    database = forecast_database_path(PROJECT_ROOT)
    if output.resolve() == database:
        raise ValueError(f"Excel 汇总输出不能覆盖销量数据库：{database}")
    if not shared:
        return None
    if database in {source.resolve(), mapping.resolve()}:
        raise ValueError(f"销量数据库不能覆盖来源文件：{database}")
    return database


def _build_secondary(source, output, mapping_path, orders_dir, as_of_date, database, resources):
    if database is not None and orders_dir is None:
        orders_dir = orders_input_directory(PROJECT_ROOT)
    inventory = {} if database is not None else None
    if database is not None:
        signature = forecast_database_signature(source, mapping_path, orders_dir, as_of_date)
    started = perf_counter()
    timings = {}
    mapping, aliases = load_mapping(mapping_path)
    for record in mapping.values():
        missing_attributes = [field for field in ("产品档位", "能源类型", "发布类型", "首销发布时段")
                              if usable_attribute(record.get(field)) == "未维护"]
        if missing_attributes:
            LOGGER.warning("[车型属性缺失] 代际=%s | 文件=%s | 缺失字段=%s | 处理=保留未维护标记，影响相应参考匹配；请补齐整理表基本信息",
                           record["历史传播名"], mapping_path.name, "、".join(missing_attributes))
    source_workbook = open_source(source, read_only=True, data_only=True)
    try:
        header_index = workbook_header_index(source_workbook)
        summary_sheet_name = find_summary_sheet(source_workbook, header_index)[0].title
        summary = read_summary(source_workbook, header_index)

        raw_curves: dict[str, dict[str, list[Any]]] = {}
        gross_sheet = GROSS_DAILY_SHEET
        day_counts = []
        small_cancel_days = 0
        published = is_edition(source)
        for target_name in ("small", "direct", "gross", "cancel", "small_cancel"):
            # Current editions expose only entered series. Older editions may
            # contain independent gross observations under the canonical sheet name.
            if published and target_name == "gross" and not (
                    {"大定进度", GROSS_DAILY_SHEET, "总大定进度", "总大定当日数量"} & set(source_workbook.sheetnames)):
                raw_curves["gross"] = {}
                continue
            try:
                curves, count, recognized_sheet, header_row = extract_quantity_table(
                    source_workbook, header_index, target_name, allow_empty=published,
                    stages=summary if published else None,
                )
            except MissingProgressSheet:
                if target_name not in {"cancel", "small_cancel"}:
                    raise
                raw_curves[target_name] = {}
                if target_name == "small_cancel":
                    LOGGER.warning("[小订退订取数] 未识别小订期退订进度数量表 | 来源=%s", source)
                LOGGER.debug("整理表缺少%s，按对应阶段从小订退订分析补缺", PROGRESS_SPECS[target_name]["preferred"])
                continue
            raw_curves[target_name] = curves
            if target_name == "gross":
                gross_sheet = recognized_sheet
            if target_name == "small_cancel":
                small_cancel_days = count
                LOGGER.info("[小订退订取数] 来源=%s | 发布版本=%s | 工作表=%s | 表头行=%d | 最大日序=D%d | 匹配行数=%d",
                            source, f"v{edition_signature(source)[1]}" if published else "工作簿",
                            recognized_sheet, header_row, count, len(curves))
            else:
                day_counts.append(count)
            LOGGER.debug(
                "识别%s：Sheet=%s，表头行=%d，%d条曲线、D1-D%d",
                PROGRESS_SPECS[target_name]["preferred"], recognized_sheet, header_row, len(curves), count,
            )
    finally:
        source_workbook.close()
    day_count = max(day_counts) if day_counts else 0
    day_headers = [f"D{index}" for index in range(1, day_count + 1)]

    # Quantity-only rows are still source facts. Missing roster metadata limits
    # forecasting, not export; keep their D-indexed observations without dates.
    known = set()
    for record in summary:
        name = str(record["车型"]).strip()
        known.add(normalize(name))
        mapped = mapping_record_for(name, mapping, aliases)
        if mapped:
            key = normalize(mapped.get("历史传播名"))
            known.update(aliases.get(key, {key}))
            known.add(normalize(mapped.get("订单分析代际名")))
    for curves in raw_curves.values():
        for name in curves:
            if normalize(name) not in known:
                summary.append({"车型": name, "代际名": name})
                known.add(normalize(name))
                LOGGER.warning("[汇总身份补缺] 代际=%s | 原因=数量表有记录、车型汇总未维护 | 处理=保留D序号真实值，日期未明确前不参与预测", name)
    models = [str(record["车型"]).strip() for record in summary]
    for model in models:
        if not mapping_record_for(model, mapping, aliases):
            LOGGER.warning("映射未维护：%s；二次处理文件的代际名暂按传播名", model)
    source_keys = {normalize(model) for model in models}
    extra_mappings = [
        record["历史传播名"]
        for key, record in mapping.items()
        if key not in source_keys and normalize(record.get("订单分析代际名")) not in source_keys
    ]
    if extra_mappings:
        LOGGER.info("[来源说明] 基本信息中%d个代际未出现在当前整理表汇总，可由其他订单来源提供数据：%s", len(extra_mappings), "、".join(extra_mappings))

    summary_identity_keys: set[str] = set()
    for model in models:
        key = normalize(model)
        summary_identity_keys.add(key)
        map_record = mapping_record_for(model, mapping, aliases)
        if map_record:
            history_key = normalize(map_record.get("历史传播名"))
            summary_identity_keys.update(aliases.get(history_key, {history_key}))
    for metric, curves in raw_curves.items():
        extras = [name for name in curves if normalize(name) not in summary_identity_keys]
        if extras:
            LOGGER.warning(
                "%s首个数量表有%d个传播名未出现在车型汇总，未写入二次处理文件：%s",
                PROGRESS_SPECS[metric]["preferred"],
                len(extras),
                "、".join(extras),
            )

    base_rows = []
    daily_small_rows, daily_direct_rows, daily_gross_rows, daily_cancel_rows, small_cancel_rows = [], [], [], [], []
    campaign_gross_sources = {}
    shared_day_cancels = {}
    as_of = _as_date(as_of_date) or date.today()
    model_data: list[dict[str, Any]] = []
    for record in summary:
        record = dict(record)
        model = str(record["车型"]).strip()
        invalid = []
        for field in REFERENCE_QUANTITY_FIELDS:
            raw = record.get(field)
            record[field] = optional_reference_quantity(raw)
            if record[field] is None and raw is not None and str(raw).strip():
                invalid.append(f"{field}={raw!r}")
        for field in REFERENCE_RATE_FIELDS:
            raw = record.get(field)
            record[field] = optional_reference_rate(raw)
            if record[field] is None and raw is not None and str(raw).strip():
                invalid.append(f"{field}={raw!r}")
        if invalid:
            LOGGER.warning("[历史维护值无效] 文件=%s | Sheet=%s | 代际=%s | 字段=%s | "
                           "处理=保留未知，等待有效日量或真实累计补缺；有效独立比例保留",
                           source.name, summary_sheet_name, model, "；".join(invalid))
        map_record = mapping_record_for(model, mapping, aliases)
        mapped = bool(str(map_record.get("订单分析代际名") or "").strip())
        generation = str(map_record.get("订单分析代际名") or model)
        mapping_status = "已映射" if mapped else "未映射·暂按传播名"
        launch_date = record.get("开始大定日期")
        end_date = record.get("小转大结束日期")
        brand = str(map_record.get("品牌") or brand_of(model))
        tier = usable_attribute(map_record.get("产品档位"))
        energy = usable_attribute(map_record.get("能源类型"))
        release_type = usable_attribute(map_record.get("发布类型"))
        release_period = usable_attribute(map_record.get("首销发布时段"))
        total_small = record.get("总小订")
        small_to_big = record.get("小订转大定量")
        gross = record.get("大定量")
        direct = record.get("直接大定量")
        cancel = record.get("小订后退定")
        raw_conversion = record.get("小订转化率")
        raw_direct_share = record.get("直接大定占比")
        raw_cancel_rate = record.get("小订后退定占比")
        conversion = raw_conversion if raw_conversion is not None else safe_div(small_to_big, total_small)
        direct_share = raw_direct_share if raw_direct_share is not None else safe_div(direct, gross)
        cancel_rate = raw_cancel_rate if raw_cancel_rate is not None else safe_div(cancel, total_small)
        net = record.get("首销期留存大定")
        raw_net_rate = record.get("留存大定率")
        net_rate = raw_net_rate if raw_net_rate is not None else safe_div(net, gross)
        lock = record.get("首销期锁单")
        calculated_lock_rate = safe_div(record.get("首销期锁单"), record.get("大定量"))
        lock_rate = calculated_lock_rate if calculated_lock_rate is not None else record.get("大定到锁单率")
        net_lock_rate = safe_div(lock, net)
        if net_lock_rate is None:
            net_lock_rate = record.get("留存大定到锁单率")
        if not any((net, lock)):
            LOGGER.debug("[初读整理表] 历史经营结果为空：%s；尚未合并其他订单来源，不要求提前填写终局", model)
        field_completeness, consistency, quality_issues = summary_quality(
            *[as_number(value) for value in (total_small, small_to_big, conversion, gross, direct,
                direct_share, cancel, cancel_rate, net, net_rate, lock, lock_rate)],
            provided_fields=tuple(record.get(field) is not None for field in (
                "总小订", "小订转大定量", "小订转化率", "大定量", "直接大定量", "直接大定占比",
                "小订后退定", "小订后退定占比", "首销期留存大定", "留存大定率", "首销期锁单", "锁单率",
            )),
        )
        quality_status = "需复核" if quality_issues else "通过" if field_completeness >= 0.75 and consistency >= 0.8 else "数据不足"
        base_rows.append([
            model, generation, mapping_status, brand, tier, energy, launch_date, release_type, end_date,
            int(as_number(record.get("首销期天数"), 0)),
            total_small, small_to_big, conversion, gross, direct, direct_share, cancel, cancel_rate,
            field_completeness, consistency, quality_status, "；".join(quality_issues),
            "历史首销参考数量汇总；映射与车型属性来自车型基本信息.xlsx单表", weekday_name(launch_date),
            release_period, net, net_rate, lock, lock_rate, net_lock_rate,
        ])

        small_curve = pad_curve(curve_for(model, raw_curves["small"], mapping, aliases, "小转大"), day_count)
        direct_curve = pad_curve(curve_for(model, raw_curves["direct"], mapping, aliases, "直接大定"), day_count)
        gross_curve = pad_curve(curve_for(model, raw_curves["gross"], mapping, aliases, "总大定"), day_count)
        cancel_curve = pad_curve(curve_for(model, raw_curves["cancel"], mapping, aliases, "退订"), day_count)
        small_cancel_curve = curve_for(model, raw_curves["small_cancel"], mapping, aliases, "小订期退订")
        # Keep an independent check against the source before padding and rebuilding
        # both progress tables from the same calendar-day row.
        small_end = _as_date(record.get("小订结束日期"))
        if orders_dir is not None and small_end and small_end == _as_date(launch_date):
            start = _as_date(record.get("小订开始日期"))
            n = (small_end - start).days + 1 if start and start <= small_end else 0
            value = small_cancel_curve[n-1] if 0 < n <= len(small_cancel_curve) else None
            if n:
                shared_day_cancels[generation, small_end.isoformat()] = (f"D{n}", value)
            if value is None and small_end <= as_of:
                if not n:
                    reason = "小订开始日期缺失或无效"
                elif not small_cancel_curve:
                    reason = "未匹配到车型退订进度行"
                elif n > len(small_cancel_curve):
                    reason = "末日超出退订进度列范围"
                else:
                    reason = "末日未读到有效数量"
                last = max((i for i, v in enumerate(small_cancel_curve, 1) if v is not None), default=0)
                LOGGER.info("[同日退订缺失] 代际=%s | 小订末日及首销D1=%s | 小订期退订进度=%s | 原因=%s | "
                            "该行最后有效日序=%s | 处理=检查同日日度退订",
                            model, small_end, f"D{n}" if n else "日序未知", reason, f"D{last}" if last else "无")
        small_cancel_curve = pad_curve(small_cancel_curve, small_cancel_days)
        # Only a declared direct launch makes a missing conversion count zero.
        direct_launch = has_reservation(record) is False
        combined = direct_curve if direct_launch else combine_daily(small_curve, direct_curve)
        if published and orders_dir is not None:
            component_source = "直接大定进度" if direct_launch else "小转大进度＋直接大定进度"
            for index, value in enumerate(gross_curve):
                if value not in (None, "") or combined[index] is not None:
                    campaign_gross_sources[model, f"D{index+1}"] = (
                        gross_sheet if value not in (None, "") else component_source)
        gross_curve = [value if value not in (None, "") else combined[index]
                       for index, value in enumerate(gross_curve)]
        daily_small_rows.append([model, *small_curve])
        daily_direct_rows.append([model, *direct_curve])
        daily_gross_rows.append([model, *gross_curve])
        daily_cancel_rows.append([model, *cancel_curve])
        small_cancel_rows.append([model, *small_cancel_curve])
        model_data.append({
            "model": model, "generation": generation, "mapping_status": mapping_status, "tier": tier, "days": int(as_number(record.get("首销期天数"), 0)),
            "total_small": total_small, "small_to_big": small_to_big, "gross": gross, "direct": direct,
            "cancel": cancel, "small_curve": small_curve, "direct_curve": direct_curve, "gross_curve": gross_curve, "cancel_curve": cancel_curve,
            "small_cancel_curve": small_cancel_curve,
            "quality_status": quality_status, "quality_issues": quality_issues,
        })

    workbook = Workbook()
    workbook.remove(workbook.active)
    field_rows = [
        [
            "车型基本信息",
            "传播名/代际名/品牌/别名/产品档位/能源类型/发布类型/小订发布时段/首销发布时段",
            "统一读取车型基本信息.xlsx的“车型基本信息”Sheet；以历史传播名为唯一键，原始表简称/别名用于进度表匹配，映射和车型属性均取同一行",
            "车型基本信息.xlsx",
        ],
        ["经营结果", "留存大定/锁单", "按表头读取阶段汇总；大定到锁单率统一按首销期锁单/总大定计算，任一数量缺失时不输出该比例", source.name],
        ["历史首销数量", "首销逐日参考数量", "生成时读取D1、D2…当日数量；汇总文件只保留预测所需参考结果，不复制原始Sheet", source.name],
        ["小订", "逐日数量", "同车型同日期：车型配置逐日小订→小订选配比例by天→小订退订分析分时按日汇总；需同一小订开始日期及维护窗口", DAILY_SHEET],
        ["小转大", "累计完成度", "累计当日小转大数量/总小转大", "小转大当日数量+传播名汇总"],
        ["直接大定", "累计完成度", "累计当日直接大定数量/总直接大定", "直接大定当日数量+传播名汇总"],
        ["总大定", "累计完成度", "累计(当日小转大+当日直接大定)/总大定", "小转大当日数量+直接大定当日数量+预测基准总表"],
        ["小订转化", "累计小订转化率", "Python刷新时逐日累计：累计小转大当日数量/总小订", "小转大当日数量+预测基准总表"],
        ["小订退订", LAUNCH_CANCEL_SHEET, "首销窗口的小订退订累计/总小订。D1与小订末日同日时优先取小订末日填报，缺值或不同日时取小订退订分析的日度退订。D2起首销期退订进度优先。", source.name],
        ["小订退订", SMALL_CANCEL_SHEET, "小订窗口的小订退订累计/总小订。含与首销D1同日的末日，优先取小订期退订进度，缺值取小订退订分析的日度退订。", source.name],
        ["直接大定", "累计直接大定占比", "累计直接大定/累计总大定", "小转大当日数量+直接大定当日数量"],
        ["直接大定", "每日直接大定占比", "当日直接大定/当日总大定", "小转大当日数量+直接大定当日数量"],
        ["D1/D2", "预测指标", "从历史首销逐日数量提取D1、D2；口径不一致时保留原数量但不生成结构指标", "历史首销参考数量"],
        ["数据质量", "字段完整度/口径一致性", "字段完整度检查必要字段是否有值；口径一致性校验数量勾稽与比例范围，异常指标不参与网页评分", "车型基本信息+首销D1D2预测指标"],
        ["节假日", "法定节假日", "不写入本文件；网页按中国法定节假日与调休工作日自动判断", "core/china_calendar.py"],
    ]
    write_rows(workbook, "字段说明", ["模块", "内容", "读取/计算规则", "来源"], field_rows, "FieldDefinitions")
    field_sheet = workbook["字段说明"]
    field_sheet.column_dimensions["A"].width = 18
    field_sheet.column_dimensions["B"].width = 42
    field_sheet.column_dimensions["C"].width = 68
    field_sheet.column_dimensions["D"].width = 34
    for row in field_sheet.iter_rows(min_row=2):
        for cell in row:
            cell.alignment = _WRAPPED_ALIGNMENT
        field_sheet.row_dimensions[row[0].row].height = 34
    field_sheet.row_dimensions[2].height = 48
    base_headers = ["传播名", "代际名", "映射状态", "品牌", "产品档位", "能源类型", "发布日", "发布类型", "首销截止", "首销天数", "总小订", "总小转大", "小订转化率", "总大定", "总直接大定", "直接大定占比", "总退订", "退订率", "字段完整度", "口径一致性", "质量状态", "质量问题", "数据来源", "发布星期", "首销发布时段", "首销期留存大定", "留存大定率", "首销期锁单", "大定到锁单率"]
    base_headers.append("留存大定到锁单率")
    write_rows(workbook, "预测基准总表", base_headers, base_rows, "ForecastBaseline", PERCENT_FIELDS | {"留存大定到锁单率"})

    d12_headers = D12_HEADERS
    d12_rows = []
    for item in model_data:
        s1, s2 = (item["small_curve"] + [None, None])[:2]
        d1, d2 = (item["direct_curve"] + [None, None])[:2]
        g1, g2 = (item["gross_curve"] + [None, None])[:2]
        c1, c2 = (item["cancel_curve"] + [None, None])[:2]
        d1_valid, d1_issue = day_structure_quality(s1, d1, g1, "D1")
        d2_valid, d2_issue = day_structure_quality(s2, d2, g2, "D2")
        def pair(left, right):
            return left + right if left is not None and right is not None else None
        s12, d12, g12, c12 = pair(s1, s2), pair(d1, d2), pair(g1, g2), pair(c1, c2)
        d12_valid, d12_issue = day_structure_quality(s12, d12, g12, "D1+D2")
        valid_s1, valid_d1, valid_g1 = (s1, d1, g1) if d1_valid else (None, None, None)
        valid_s2, valid_d2, valid_g2 = (s2, d2, g2) if d2_valid else (None, None, None)
        valid_s12, valid_d12 = (s12, d12) if d12_valid else (None, None)
        structure_issues = [issue for issue in (d1_issue, d2_issue, d12_issue) if issue]
        d12_rows.append([
            item["model"], item["generation"],
            s1, s2, safe_div(valid_s2, valid_s1), safe_div(valid_s1, valid_s12),
            d1, d2, safe_div(valid_d2, valid_d1), safe_div(valid_d1, valid_d12),
            g1, safe_div(valid_s1, valid_g1), safe_div(valid_d1, valid_g1),
            g2, safe_div(valid_s2, valid_g2), safe_div(valid_d2, valid_g2),
            c1, safe_div(c1, item["total_small"]), c2, safe_div(c2, item["total_small"]), safe_div(c12, item["total_small"]),
            "通过" if d1_valid else "异常", "通过" if d2_valid else "异常", "通过" if d12_valid else "异常", "；".join(structure_issues),
        ])
    write_rows(workbook, D12_SHEET, d12_headers, d12_rows, "D1D2Metrics", PERCENT_FIELDS)

    write_rows(workbook, "小转大当日数量", ["传播名", *day_headers], daily_small_rows, "DailySmallToBig")
    write_rows(workbook, "直接大定当日数量", ["传播名", *day_headers], daily_direct_rows, "DailyDirect")
    write_rows(workbook, GROSS_DAILY_SHEET, ["传播名", *day_headers], daily_gross_rows, "DailyGross")
    write_rows(workbook, LAUNCH_CANCEL_DAILY_SHEET, ["传播名", *day_headers], daily_cancel_rows, "DailyCancel")
    small_cancel_headers = [f"D{i+1}" for i in range(small_cancel_days)]
    write_rows(workbook, SMALL_CANCEL_DAILY_SHEET, ["传播名", *small_cancel_headers], small_cancel_rows, "SmallDailyCancel")
    def completion(values, total):
        # cumulative(values, None) returns counts, not rates. An unknown
        # maintained denominator must instead leave every completion blank.
        return cumulative(values, total) if total is not None else [None]*len(values)
    write_rows(workbook, SMALL_CANCEL_SHEET, ["传播名", *small_cancel_headers],
               [[item["model"], *completion(item["small_cancel_curve"], item["total_small"])] for item in model_data],
               "SmallCumulativeCancelRate", set(small_cancel_headers))

    derived_specs = [
        ("小转大累计完成度", "small_curve", "small_to_big", "SmallCompletion"),
        ("直接大定累计完成度", "direct_curve", "direct", "DirectCompletion"),
        (GROSS_PROGRESS_SHEET, "gross_curve", "gross", "GrossCompletion"),
    ]
    for sheet_name, curve_field, denominator_field, table_name in derived_specs:
        rows = [[item["model"], *completion(item[curve_field], item[denominator_field])] for item in model_data]
        write_rows(workbook, sheet_name, ["传播名", *day_headers], rows, table_name, set(day_headers))

    cumulative_conversion_rows = [
        [item["model"], *completion(item["small_curve"], item["total_small"])]
        for item in model_data
    ]
    write_rows(
        workbook,
        "累计小订转化率",
        ["传播名", *day_headers],
        cumulative_conversion_rows,
        "CumulativeConversion",
        set(day_headers),
    )

    cumulative_cancel_rows = [
        [item["model"], *completion(item["cancel_curve"], item["total_small"])]
        for item in model_data
    ]
    write_rows(
        workbook,
        LAUNCH_CANCEL_SHEET,
        ["传播名", *day_headers],
        cumulative_cancel_rows,
        "CumulativeCancelRate",
        set(day_headers),
    )
    cumulative_direct_share_rows = []
    daily_direct_share_rows = []
    for item in model_data:
        direct_running = cumulative(item["direct_curve"])
        gross_running = cumulative(item["gross_curve"])
        cumulative_direct_share_rows.append([item["model"], *[safe_div(direct_running[index], gross_running[index]) for index in range(day_count)]])
        daily_direct_share_rows.append([item["model"], *[safe_div(item["direct_curve"][index], item["gross_curve"][index]) for index in range(day_count)]])
    write_rows(workbook, "累计直接大定占比", ["传播名", *day_headers], cumulative_direct_share_rows, "CumulativeDirectShare", set(day_headers))
    write_rows(workbook, "每日直接大定占比", ["传播名", *day_headers], daily_direct_share_rows, "DailyDirectShare", set(day_headers))

    direct = database is not None and summary_excel(output) is None
    if not direct:
        output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_name(f".{output.stem}.{uuid4().hex}.refreshing{output.suffix}")
    # summary_scope reads the in-memory workbook. Keep the temporary name for
    # source attribution but do not create a file until all checks have passed.
    resources.callback(workbook.close)
    timings['历史基准'] = perf_counter() - started
    if orders_dir is not None:
        stage_started = perf_counter()
        append_forecast_inputs(workbook, source, mapping_path, orders_dir, as_of_date,
                               preserve_layout=False, cache_dir=excel_cache_directory(), inventory=inventory)
        # These source copies feed both the roster and raw small-order history.
        # Do not let an invalid copied value bypass the normalized baseline.
        copied_summaries = [r.get("汇总Sheet") for r in table_records(workbook, INDEX_SHEET)
                            if r.get("类别") == "历史" and r.get("原始Sheet") == summary_sheet_name]
        for name in dict.fromkeys(["车型基本信息", *copied_summaries]):
            if name in workbook.sheetnames:
                normalize_reference_sheet(workbook[name])
        timings['读取整理订单来源'] = perf_counter() - stage_started
        stage_started = perf_counter()
        append_forecast_views(temporary, as_of_date, workbook=workbook, campaign_gross_sources=campaign_gross_sources,
                              shared_day_cancels=shared_day_cancels)
        timings['合并计算与结果排版'] = perf_counter() - stage_started
    stage_started = perf_counter()
    if database is not None or '车型基本信息' in workbook.sheetnames:
        append_schedule_dates(workbook, mapping)
    reorder_summary_sheets(workbook)
    sheet_count = len(workbook.sheetnames)
    if not direct:
        resources.enter_context(stage_excel(output, temporary, workbook))
    if database is not None:
        from core.summary_sqlite import publish_workbook
        staged_db = database.with_name(f".{database.stem}.{uuid4().hex}.sqlite3")
        resources.callback(staged_db.unlink, missing_ok=True)
        metadata = forecast_page_metadata(workbook, orders_dir, inventory)
        if direct:
            metadata["export_layout"] = {
                sheet.title: {"freeze": sheet.freeze_panes,
                              "percent": [c.column for c in sheet[2] if "%" in c.number_format] if sheet.max_row >= 2 else []}
                for sheet in workbook.worksheets}
        publish_workbook(staged_db, workbook, source_path=None if direct else temporary,
                         signature=signature, metadata=metadata)
        with publication_lock(output):
            if signature != forecast_database_signature(source, mapping_path, orders_dir, as_of_date):
                raise ValueError("生成期间订单输入已变化，请重新刷新")
            check_current_edition(source)
            if direct:
                os.replace(staged_db, database)
            else:
                publish_summary_pair(temporary, output, staged_db, database, resources)
    else:
        replace_summary(temporary, output)
    timings['最终保存'] = perf_counter() - stage_started
    LOGGER.info('[销量汇总耗时] %s | 总计 %.2fs',
                ' | '.join(f'{name} {seconds:.2f}s' for name, seconds in timings.items()),
                perf_counter() - started)
    LOGGER.info("刷新完成：%s（%d个传播名、%d天、%d个Sheet）", database if direct else output, len(models), day_count, sheet_count)


def append_schedule_dates(book, mapping):
    """Keep calendar inputs beside the effective dates in both public outputs."""
    from copy import copy
    from core.forecast_summary import MASTER_SHEET
    sheet = book[MASTER_SHEET]
    headers = [cell.value for cell in sheet[1]]
    if "代际名" not in headers:
        return
    extra = ("盲订开始日期", "配置公开日期", "小订延期至", "首销延期至",
             "原定小订开始", "原定小订结束", "原定首销开始", "原定首销结束")
    columns = [k for k in extra if k not in headers]
    for row in range(1, sheet.max_row + 1):
        existing = dict(zip(headers, (cell.value for cell in sheet[row])))
        name = existing.get("二级代际名") or existing.get("代际名")
        record = mapping.get(normalize(name), {}) if name else {}
        if (record.get("代际名") and record["代际名"] != existing.get("代际名")):
            record = {}
        for j, field in enumerate(columns, len(headers)+1):
            raw = record.get(field)
            if field.startswith("原定") and field not in record:
                raw = existing.get(field[2:])
            if field.startswith("原定") and not any(record.get(k) for k in extra[:4]):
                raw = existing.get(field[2:])
            cell = sheet.cell(row,j)
            cell.value = field if row == 1 else _as_date(raw)
            cell._style = copy(sheet.cell(row, headers.index("小订开始")+1)._style)
            if row > 1:
                cell.number_format = "yyyy-mm-dd"
    fit_summary_columns(sheet)


def replace_summary(temporary, output):
    try:
        os.replace(temporary, output)
    except PermissionError as exc:
        raise PermissionError(f"无法覆盖 {output}，请确认 Excel 中没有打开该文件") from exc


def publish_summary_pair(temporary, output, staged_db, database, resources):
    """Both editions are fully built before either published file changes."""
    previous = None
    if output.exists():
        previous = output.with_name(f".{output.stem}.{uuid4().hex}.bak")
        resources.callback(previous.unlink, missing_ok=True)
        try:
            os.link(output, previous)
        except OSError:
            shutil.copy2(output, previous)
    try:
        replace_summary(temporary, output)
        os.replace(staged_db, database)
    except BaseException:
        # Roll back only if the Excel rename succeeded but SQLite is still staged.
        if temporary.exists() or not staged_db.exists():
            raise
        if previous is None:
            output.unlink()
        else:
            os.replace(previous, output)
        raise


def forecast_order_files(directory: Path) -> list[Path | PublishedReport]:
    return [path for path in forecast_source_files(directory) if any(key in path.name for key in ORDER_FILE_KEYWORDS)]


def subject_files(directory):
    return [path for path in forecast_source_files(directory)
            if path.name not in {SUMMARY_NAME, FORECAST_SOURCE_PATH.name}
            and not path.name.endswith(".refreshing.xlsx")]


def subject_evidence(book):
    """Retain only the inputs that subject discovery reads from this workbook."""
    chart_names = [row[0] for sheet in book.worksheets if "图表" in sheet.title
                   for row in sheet.iter_rows(max_col=1, values_only=True) if row[0] is not None]
    return book.sheetnames, chart_names


def forecast_page_metadata(workbook, directory, inventory):
    sheet_names, chart_names, errors = [], [], []
    loaded = 0
    paths = subject_files(directory)
    for path in paths:
        if path in inventory:
            names, values = inventory[path]
        elif isinstance(path, PublishedReport):
            names, _ = path.read(subjects_only=True)
            values = []
        else:
            try:
                with path.open("rb") as stream:
                    book = load_workbook(stream, read_only=True, data_only=True, keep_links=False)
                    try:
                        names, values = subject_evidence(book)
                    finally:
                        book.close()
            except Exception as exc:
                if subject_only_workbook(path.name) and isinstance(exc, SUMMARY_FORMAT_ERRORS):
                    LOGGER.warning("跳过损坏的车型识别辅助表 %s：%s", path.name, exc)
                    continue
                message = f"Excel读取失败: {path.name}: {exc}"
                LOGGER.error("%s", message)
                errors.append(message)
                continue
        loaded += 1
        sheet_names.extend(names)
        chart_names.extend(values)
    subjects = subjects_from_sources(sheet_names, chart_names, visible_target_names(workbook))
    return {"subjects": [subject.to_dict() for subject in subjects], "load_errors": errors,
            "source_count": loaded}


def forecast_database_signature(source, mapping, directory, as_of_date):
    facts = [forecast_signature(source, mapping, directory, as_of_date), str(directory.resolve()), summary_excel("excel") or "sqlite"]
    for path in subject_files(directory):
        if isinstance(path, PublishedReport):
            facts.append(path.identity)
            continue
        stat = path.stat()
        facts.append((str(path.resolve()), stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns))
    for module in ("discovery.py", "summary_sqlite.py", "models.py"):
        facts.append(hashlib.sha256((GENERATE_HTML_ROOT / "core" / module).read_bytes()).hexdigest())
    return hashlib.sha256(json.dumps(facts, ensure_ascii=False).encode()).hexdigest()


def fit_summary_columns(sheet):
    """Fit only new human-readable summary tables; preserve imported source formats."""
    def text_width(value):
        return sum(2 if unicodedata.east_asian_width(char) in {"W", "F"} else 1 for char in str(value))
    for column in sheet.iter_cols():
        width = min(72, max(13, max((text_width(cell.value) if isinstance(cell.value, str) else 12 for cell in column if cell.value is not None), default=12) + 3))
        sheet.column_dimensions[column[0].column_letter].width = width
        for cell in column[1:]:
            if isinstance(cell.value, str) and text_width(cell.value) > width - 3:
                cell.alignment = Alignment(vertical="center", wrap_text=True)
                sheet.row_dimensions[cell.row].height = max(sheet.row_dimensions[cell.row].height or 18, 18 * math.ceil(text_width(cell.value) / (width - 3)))
            if isinstance(cell.value, bool):
                cell.number_format = "General"


def forecast_signature(source, mapping, directory, as_of_date, *, legacy=False):
    inputs = [source, mapping, *forecast_order_files(directory)]
    if legacy:
        inputs.extend(REFRESH_CODE_DEPENDENCIES)
    facts = [path.identity if isinstance(path, PublishedReport) else
             edition_signature(path) if is_edition(path) else
             (str(path.resolve()), path.stat().st_size, path.stat().st_mtime_ns) for path in inputs]
    if not legacy:
        # Identical calculation code can be installed in a new release directory
        # with new mtimes. Only its content affects the workbook.
        facts.extend((path.relative_to(GENERATE_HTML_ROOT).as_posix(), hashlib.sha256(path.read_bytes()).hexdigest())
                     for path in REFRESH_CODE_DEPENDENCIES)
    digest = hashlib.sha256(json.dumps([as_of_date or date.today().isoformat(), facts], ensure_ascii=False).encode()).hexdigest()
    return digest if legacy else "v2:" + digest


def append_forecast_inputs(workbook, source, mapping_path, orders_dir, as_of_date, preserve_layout=True, *, cache_dir=None, inventory=None):
    """Consolidate values and formats, never fill blanks or add duplicate orders."""
    directory = []
    source_ranges = {}
    source_counters = {"小订": 0, "首销": 0, "平销": 0, "其他": 0}

    def source_group(kind, filename):
        if kind == "历史":
            return "历史"
        if kind == "映射":
            return "车型"
        if "小订退订分析" in filename or "小订选配比例" in filename:
            return "小订"
        if "首销期订单节奏" in filename:
            return "首销"
        if "锁单选配比例" in filename:
            return "平销"
        return "其他"

    def import_sheet(sheet, kind, filename, preferred=None):
        group = source_group(kind, filename)
        if preferred is None:
            source_counters[group] += 1
            name = f"源_{group}_{source_counters[group]:03d}_{sheet.title}"[:31]
        else:
            name = preferred
        if name in workbook.sheetnames:
            raise ValueError(f"汇总Sheet名冲突：{name}")
        target = workbook.create_sheet(name)
        styles = {}
        # Production removes source tabs after resolving values. Copying blank
        # styled areas and decorative formatting only wastes time/memory there.
        rows = sheet.iter_rows() if preserve_layout else ([cell] for cell in sheet._cells.values() if cell.value is not None)
        for row in rows:
            for cell in row:
                if cell.value is None and not cell.has_style:
                    continue
                dest = target.cell(cell.row, cell.column, cell.value)
                # Cached formula results are imported, with source numeric formats.
                if isinstance(cell.value, str):
                    dest.data_type = "s"
                if not preserve_layout:
                    dest.number_format = cell.number_format
                    continue
                if cell.style_id not in styles:
                    dest.font = copy(cell.font)
                    dest.fill = copy(cell.fill)
                    dest.border = copy(cell.border)
                    dest.alignment = copy(cell.alignment)
                    dest.number_format = cell.number_format
                    styles[cell.style_id] = copy(dest._style)
                else:
                    dest._style = copy(styles[cell.style_id])
        for source_dimensions, target_dimensions in ((
            (sheet.column_dimensions, target.column_dimensions),
            (sheet.row_dimensions, target.row_dimensions),
        ) if preserve_layout else ()):
            for key, dimension in source_dimensions.items():
                dest_dimension = copy(dimension)
                # Dimension.__copy__ retains the source worksheet and style IDs.
                # Rebind before registering each style component in the new book.
                dest_dimension.parent = target
                dest_dimension._style = None
                if dimension.has_style:
                    for attribute in (
                        "font", "fill", "border", "alignment", "protection",
                        "number_format", "quotePrefix", "pivotButton",
                    ):
                        setattr(dest_dimension, attribute, copy(getattr(dimension, attribute)))
                target_dimensions[key] = dest_dimension
        for area in (sheet.merged_cells.ranges if preserve_layout else ()):
            target.merge_cells(str(area))
        target.freeze_panes = sheet.freeze_panes
        target.auto_filter = copy(sheet.auto_filter)
        target.sheet_view.showGridLines = False
        if not any(row[1] == filename and row[2] == sheet.title for row in directory):
            directory.append([kind, filename, sheet.title, name, sheet.max_row, sheet.max_column])

    for path, kind in [(source, "历史"), (mapping_path, "映射"), *[(path, "订单") for path in forecast_order_files(orders_dir)]]:
        file_started = perf_counter()
        if isinstance(path, PublishedReport):
            names, tables = path.read()
            if inventory is not None:
                inventory[path] = names, []
            group = source_group(kind, path.name)
            for label, rows in tables.items():
                source_counters[group] += 1
                name = f"源_{group}_{source_counters[group]:03d}"
                target = workbook.create_sheet(name)
                fill_rows(target, rows)
                directory.append([kind, path.name, label, target.title, target.max_row, target.max_column])
            LOGGER.debug("[销量汇总来源耗时] 订单报表=%s | SQL 读取与整理 %.2fs",
                         path.name, perf_counter() - file_started)
            continue
        book = (open_source(path, read_only=False, data_only=True) if preserve_layout or is_edition(path)
                else load_data_workbook(path, assert_output_is_private(
                    cache_dir if cache_dir is not None else excel_cache_directory())))
        loaded = perf_counter()
        try:
            if kind == "订单":
                if inventory is not None:
                    inventory[path] = subject_evidence(book)
                source_ranges[path.name] = _source_date_range(WorkbookItem(path, book))
            campaign_names = campaign_sheet_names(book) if kind == "历史" else ()
            for sheet in book.worksheets:
                if kind == "历史" and sheet.title not in campaign_names and not (sheet is book.worksheets[0] and sheet.title != "小订进度" and stage_records(path)):
                    continue
                if kind == "映射" and stage_records(path):
                    if sheet is book.worksheets[0]:
                        import_sheet(sheet, kind, path.name, "车型基本信息")
                    continue
                if kind == "映射" and sheet.title not in {"车型基本信息", "传播名代际映射", "车型代际映射"}:
                    continue
                if kind == "订单":
                    if "图表" in sheet.title:
                        continue
                    if "锁单选配比例" in path.name and grain_from_sheet(sheet.title) not in {"day", "week"}:
                        continue
                    if "首销期订单节奏" in path.name and grain_from_sheet(sheet.title) not in {"day", "hour"}:
                        continue
                    if "小订选配比例" in path.name and grain_from_sheet(sheet.title) != "day":
                        continue
                import_sheet(sheet, kind, path.name, sheet.title if kind != "订单" else None)
        finally:
            book.close()
        LOGGER.debug('[销量汇总来源耗时] 文件=%s | 类别=%s | 解析 %.2fs | 来源整理 %.2fs',
                     path.name, kind, loaded - file_started, perf_counter() - loaded)
    write_rows(workbook, INDEX_SHEET, ["类别", "原始文件", "原始Sheet", "汇总Sheet", "行数", "列数", "阅读用途", "文件数据开始日期", "文件数据结束日期"], [
        [*row, {
            "历史": "历史参考与预测基准",
            "映射": "车型名称与属性映射",
            "订单": "当前真实订单候选来源",
        }.get(row[0], "来源明细"), *[day.isoformat() if day else None for day in (source_ranges.get(row[1]) or (None, None))]]
        for row in directory
    ], "ForecastSources")
    fit_summary_columns(workbook[INDEX_SHEET])
    write_rows(workbook, "汇总说明", ["项目", "内容"], [
        ["文件用途", "统一保存小订、首销、平销历史参考及当前真实订单，网页从本文件读取。"],
        ["更新方式", "更新原始文件后运行main.py。汇总明细由脚本刷新，手工修改会被覆盖。"],
        ["数据边界", "缺失保持空白，真实0保留为0。历史合成曲线、当日快照和未来日期单独标识，不作为已结束日期真实值。"],
        ["退订口径", "小订首销平销by天按小订、小订退订相邻排列。首销日小订退订按整理表→日度退订逐日补缺；累计率由选定日量、真实期初基数及可兼容累计点计算，仅截首销日期，不混用大定退订。"],
        ["阅读顺序", "先看字段说明、车型基本信息和数据来源目录；再看小订及退订逐日、当前小订分时、当前订单逐日和当前首销分时；最后核对预测参考。"],
        ["当前结果区", "车型基本信息合并阶段；真实小订按车型配置逐日小订→小订选配比例by天→小订退订分析分时汇总，退订独立取小订退订分析。"],
        ["预测参考区", "车型基本信息、首销D1D2预测指标及首销参考曲线：保留首销预测现有参考数据和计算结果，首销预测继续读取这些既有口径。"],
        ["历史与资料区", "车型基本信息、小订及退订逐日和预测基准总表：用于名称映射、车型属性、当前阶段及历史小订/首销基准核对。"],
        ["来源说明", "本文件只保留预测所需的汇总结果，不复制原始订单Sheet，也不重复展示可由统一逐日表表达的明细；数据来源目录记录对应汇总位置。"],
        ["取数规则", "按原有阶段优先级逐字段回退；同类文件全部纳入，普通重叠保留排序后首个非空值，同值去重。边界周仅在两个原始文件日期范围分别截止6月30日/12月31日、从次日开始且互不重叠时累加不同有效数量；单文件已跨界、范围重叠或无法确认衔接时不累加。日期范围由真实逐日数量或明确导出起止日期确定，来源目录保留该证据；占比重算或加权，不直接相加。"],
        ["首销数据说明", "首销逐日数据与首销参考曲线承担不同预测用途，虽然部分车型数值可能相同，本次不合并、不改取数来源。"],
        ["汇总日期", as_of_date or date.today().isoformat()],
        ["刷新签名", forecast_signature(source, mapping_path, orders_dir, as_of_date)],
    ], "ForecastSummaryGuide")
    workbook.move_sheet("汇总说明", offset=-workbook.index(workbook["汇总说明"]))
    workbook["汇总说明"].column_dimensions["B"].width = 105


def _mix_editions(targets):
    """Index only published secondary names formed by appending a version."""
    editions = defaultdict(list)
    for name, target in targets.items():
        parent = str(target.get("primary_generation") or "").strip()
        secondary = str(target.get("secondary_generation") or "").strip()
        if not parent or not secondary.startswith(parent):
            continue
        version = secondary[len(parent):].strip().removesuffix("版").strip()
        start, end = calendar_day(target.get("launch_date")), calendar_day(target.get("end_date"))
        if version and start and start <= end:
            editions[parent].append((name, version, start, end))
    return editions


def _power_editions(editions):
    return {version for _, version, _, _ in editions} == {"增程", "纯电"}


def _edition_mix_values(sheet, filename, keyword, grain, editions, totals, versions, power_rows):
    """Select the breakdown for each physical export, then reconcile its counts."""
    from core.excel import cell_source_text, display_period, join_source_texts
    from modules.sales_forecast import _as_date, _iso_week_bounds, _optional_count

    def normalized(text):
        return re.sub(r"\s+", "", text).casefold()

    # Classify before filtering dates: Pro Max must not be counted as Pro
    # just because the Pro Max campaign has already ended.
    tokens = {normalized(version) for _, version, _, _ in editions}
    matches = defaultdict(list)
    for index, category in versions.items():
        label = normalized(category)
        found = [token for token in tokens if token in label]
        specific = [token for token in found if not any(token != other and token in other for other in found)]
        if len(specific) == 1:
            matches[specific[0]].append(index)
    classified = {r for group in matches.values() for r in group}
    by_power = _power_editions(editions)
    # Mix rows describe retained orders, even on zero-cancellation
    # days when the gross and retained totals happen to be equal.
    field = "lock" if keyword == "锁单选配比例" else "net"
    audit = EditionMixLog(sheet, filename, "交车锁单" if field == "lock" else "留存大定",
                          dimension="动力" if by_power else "版本")
    row_sources = getattr(sheet, "_mix_row_sources", None)
    column_sources = getattr(sheet, "_mix_column_sources", None)

    def quantities(rows, col):
        return {r: _optional_count([sheet.cell(r, col).value], 0) for r in rows
                if row_sources is None or not row_sources[r].isdisjoint(column_sources[col])}

    rejected = 0
    for header in sheet[1][3:]:
        if grain == "day":
            day = _as_date(header.value)
            if not day:
                continue
            period = first = last = day.isoformat()
        else:
            period = display_period(header.value, header.number_format)
            bounds = _iso_week_bounds(period)
            if not bounds:
                continue
            first, last = (day.isoformat() for day in bounds)
        # Keep tracking each edition after launch, including sibling launches.
        # Split weeks crossing its launch boundary from daily quantities only.
        active = [(name, version) for name, version, start, end in editions
                  if start <= first and (last <= end or first > end)]
        if not active:
            continue
        col = header.column
        # Use the exact 动力/数量 rows, never shares or e.g. 动力+雷达.
        # Older exports without this dimension may still supply version counts.
        # A present but invalid power column must not fall back to versions.
        power = quantities(power_rows, col) if by_power else {}
        dimension, labels = ("动力", power_rows) if power else ("版本", versions)
        counts = power or quantities(versions, col)
        if power and (len(power) != len(tokens) or {power_rows[r] for r in power} != tokens):
            for name, _ in active:
                audit.record(col, period, name, "动力分类缺失或重复", "分类=" + "、".join(power_rows[r] for r in power))
            rejected += 1
            continue
        # The two workbooks have different bases. Never distribute a primary
        # total by share or treat a blank quantity cell as zero.
        if not counts or None in counts.values():
            blanks = [labels[r] for r, value in counts.items() if value is None]
            for name, _ in active:
                audit.record(col, period, name, f"{dimension}数量为空或无效" if blanks else "当期无版本行",
                             "、".join(blanks[:3]))
            rejected += 1
            continue
        total = sum(counts.values())
        expected = _optional_count([sheet.cell(totals[field], col).value], 0) if field in totals else None
        if expected != total:
            reason = "缺少总量行" if field not in totals else "总量为空或无效" if expected is None else f"{dimension}合计与总量不符"
            for name, _ in active:
                audit.record(col, period, name, reason, f"{dimension}合计={total} 总量={expected if expected is not None else '缺失'}")
            rejected += 1
            continue
        if by_power and not power:
            unassigned = [r for r, count in counts.items() if count and r not in classified]
            if unassigned:
                examples = "、".join(f"{versions[r]}={counts[r]}" for r in unassigned[:5])
                for name, _ in active:
                    audit.record(col, period, name, "无动力数量且版本有量未归类",
                                 f"未归类={sum(counts[r] for r in unassigned)} 明细={examples}")
                rejected += 1
                continue
        for name, version in active:
            rows = ([r for r in power if power_rows[r] == version] if power else
                    [r for r in matches[normalized(version)] if r in counts])
            if not rows:
                audit.record(col, period, name, "未匹配到唯一版本", f"关键词={version} 候选={'、'.join(versions[r] for r in list(counts)[:5])}")
                continue
            quantity = sum(counts[r] for r in rows)
            status = "通过（动力数量）" if power else "通过（无动力行，按版本数量）" if by_power else "通过"
            if not quantity:
                status += "（总量为0）" if not total else "（该代际为0）"
            audit.record(col, period, name, status, f"关键词={version} 数量={quantity} 总量={total} "
                         f"匹配={'、'.join(f'{labels[r]}={counts[r]}' for r in rows[:5])}")
            source = join_source_texts(*(cell_source_text(sheet, r, col, filename) for r in rows))
            yield (name, period, field), quantity, f"{source}（{dimension}数量：{version}）"
    audit.emit()
    if rejected:
        LOGGER.warning("[二级代际选配] %s｜%s 有 %d 个数量列不全、合计不符或动力归类不明，未用于补缺",
                       filename, sheet.title, rejected)


def forecast_weekly_orders(store, dashboard, today, daily_output=None, *, collect_only=False, resolved_daily=None):
    """Collect quantities after file-boundary merging, split stage-boundary weeks by day."""
    from modules.sales_forecast import (_iso_week_bounds, _as_date, _canonical_model,
        _read_model_mapping, _fill_sparse_dates, _optional_count, _forecast_event_sheets)
    from core.forecast_summary import daily_launch_stage, daily_stage_targets
    from core.excel import (sheet_subject, display_period, _source_date_range, _source_date_ranges, subject_type,
                            cell_source_text, covered_date_source_text)
    data = dashboard.views["week"]["pages"]["预测方案"]["workspace"]["data"]
    targets = daily_stage_targets(data)
    cached = "mix_weekly" in data
    editions = _mix_editions(targets)
    mapping = {**_read_model_mapping(), **{model_key(parent): parent for parent in editions}}
    daily, weekly = data.get("mix_daily", {}), data.get("mix_weekly", {})
    selected_ranks = {}
    if not cached:
        for name, target in targets.items():
            if not target.get("secondary_generation"):
                continue
            parent = target.get("primary_generation")
            token = next((v for n, v, _, _ in editions.get(parent, []) if n == name), None)
            LOGGER.info("[二级代际排查] 配置 | 代际=%s | 一级=%s | 首销=%s～%s | 版本关键词=%s",
                        name, parent, target.get("launch_date"), target.get("end_date"),
                        token or "无法提取，请核对代际名和首销日期")

    def keep(table, identity, value, actual_source, rank):
        key = (grain, *identity)
        if identity not in table or (value is not None and
                (table[identity][0] is None or rank < selected_ranks.get(key, 99))):
            table[identity] = (value, actual_source)
            selected_ranks[key] = rank

    labels = {"大定": "gross", "总大定": "gross", "留存大定": "net", "净大定": "net", "交车锁单": "lock"}
    for keyword in (() if cached else ("大定选配比例", "锁单选配比例")):
        item = store.find(keyword)
        if item is None:
            if editions:
                LOGGER.info("[二级代际排查] 文件扫描 | 类型=%s | 未找到匹配文件", keyword)
            continue
        coverage = _source_date_ranges(item)
        if editions:
            for original in getattr(item, "_source_items", (item,)):
                span = _source_date_range(original)
                LOGGER.info("[二级代际排查] 文件扫描 | 文件=%s | 文件日期覆盖=%s | 工作表数=%d",
                            original.path.name, "～".join(map(str, span)) if span else "未知",
                            len(original.workbook.worksheets))
        matched_days = set()
        # Restore physical order across maintained aliases before selecting cells.
        for sheet in _forecast_event_sheets(item, mapping):
            grain = grain_from_sheet(sheet.title)
            if "图表" in sheet.title or grain not in {"day", "week"}:
                continue
            model = _canonical_model(sheet_subject(sheet.title), mapping)
            LOGGER.debug("[二级代际排查] 名称识别 | Sheet=%s | 代际=%s", sheet.title, model)
            if model not in targets:
                if subject_type(model) != "generation":
                    continue
                target = {"name": model, "history_model": model, "stage": "unknown", "has_small": None}
                targets[model] = target
                data.setdefault("targets", []).append(target)
            metric = stat = ""
            totals, versions, power_rows = {}, {}, {}
            by_power = _power_editions(editions.get(model, ()))
            omitted = defaultdict(dict)
            for row in sheet.iter_rows(min_row=2):
                metric = str(row[0].value or metric).strip()
                stat = str(row[1].value or stat).strip()
                if model in editions and metric in {"版本", "版本中文名称", "版本名称", "动力"} and stat == "数量":
                    category = str(row[2].value or "").strip()
                    if category and category not in {"数量", "总计", "合计", "小计", "汇总"}:
                        if metric == "动力" and by_power:
                            power_rows[row[2].row] = category.removesuffix("版").strip()
                        elif metric != "动力":
                            versions[row[2].row] = category
                field = labels.get(metric)
                if field is None or row[1].value != "数量" or row[2].value != "数量":
                    continue
                totals.setdefault(field, row[2].row)
                source = f"{item.path.name}｜{sheet.title}"
                rank = 0 if keyword == ("锁单选配比例" if field == "lock" else "大定选配比例") else 1
                observed = []
                for cell in row[3:]:
                    header = sheet.cell(1, cell.column)
                    value = _optional_count([cell.value], 0)
                    actual_source = cell_source_text(sheet, cell.row, cell.column, item.path.name) or source
                    if grain == "day":
                        day = _as_date(header.value)
                        if day:
                            observed.append({"date": day.isoformat(), field: value, "_source": actual_source})
                    else:
                        period = display_period(header.value, header.number_format)
                        if _iso_week_bounds(period):
                            keep(weekly, (model, period, field), value, actual_source, rank)
                if grain == "day":
                    # File-wide bounds prove the update cutoff, not when this
                    # generation first existed. Do not pad new models to 2021.
                    first = min((_as_date(r['date']) for r in observed), default=None)
                    filled = (_fill_sparse_dates(observed, (field,), coverage, start=first, end=today)
                              if first else observed)
                    for entry in filled:
                        actual_source = entry.get("_source") or covered_date_source_text(item, sheet, entry["date"]) or source
                        if entry.get("absent_as_zero"):
                            actual_source += "（覆盖范围内省略日期按0）"
                            if model in editions:
                                omitted[field][entry["date"]] = actual_source
                        keep(daily, (model, entry["date"], field), entry.get(field), actual_source, rank)
            if model in editions or targets.get(model, {}).get("secondary_generation"):
                if grain == "day":
                    matched_days.add(model)
                sources = getattr(sheet, "_source_matches", [(item, sheet)])
                labels_found = "、".join(label for label in ("大定", "留存大定", "交车锁单") if labels[label] in totals)
                LOGGER.info("[二级代际排查] 表匹配 | 代际=%s | 来源=%s | 可用总量行=%s | 版本数量行=%d | 动力数量行=%d | 取数=%s",
                            model, "、".join(f"{getattr(s, '_source_file', None) or file.path.name}｜{s.title}" for file, s in sources),
                            labels_found or "无", len(versions), len(power_rows),
                            "独立版本表" if model not in editions else "优先动力数量" if power_rows else
                            "按版本校验" if versions else "无数量行，无法拆分")
            if versions or power_rows:
                supported = set()
                for identity, value, source in _edition_mix_values(
                        sheet, item.path.name, keyword, grain, editions[model], totals, versions, power_rows):
                    keep(daily if grain == "day" else weekly, identity, value, source, 2)
                    supported.add((identity[0], identity[2]))
                # Only omitted columns have a known zero. Never fill an explicit
                # blank or failed reconciliation, or infer a different measure.
                for name, version, _, end in editions[model]:
                    for field, missing_days in omitted.items():
                        if (name, field) not in supported:
                            continue
                        for day, source in missing_days.items():
                            if day > end:
                                keep(daily, (name, day, field), 0, f"{source}（二级代际：{version}）", 2)
        for parent, children in editions.items():
            for name, *_ in children:
                if parent not in matched_days and name not in matched_days:
                    LOGGER.info("[二级代际排查] 表匹配 | 代际=%s | 类型=%s | 未找到一级或独立版本的by天表", name, keyword)
    # A parent mix total may include older editions already in flat sales.
    # Never use it as a fallback for an edition-based launch week.
    for model, period, field in list(weekly):
        target = targets.get(model, {})
        windows = target.get("_edition_launch_windows") or ()
        bounds = _iso_week_bounds(period)
        if not bounds:
            continue
        first, last = (d.isoformat() for d in bounds)
        # Exclude gross from the raw-week fallback too, including any week
        # that straddles an edition's launch cutoff.
        edition_flat = target.get("secondary_generation") and daily_launch_stage(target, last) == "平销"
        if (edition_flat and field == "gross") or any(start <= last and first <= end for start, end in windows):
            del weekly[model, period, field]
    data["mix_daily"], data["mix_weekly"] = daily, weekly
    if daily_output is not None:
        daily_output.update(daily)
    if collect_only:
        return []
    # Launch/day selections already carry the shared stage priority. For steady
    # sales the mix sheets remain primary; do not extend launch data over them.
    resolved = {}
    for profile in data.get("actuals", []):
        for row in profile.get("days", []):
            if row.get("date"):
                for field in ("gross", "net", "lock"):
                    resolved[(profile["model"], row["date"], field)] = (row.get(field), DAILY_SHEET + "｜字段来源")
    flat_daily = set()
    if resolved_daily is not None:
        flat_daily = {(r["订单分析代际名"], iso_day(r["日期"])) for r in resolved_daily
                      if has_flat_sales_metrics(r.get("订单阶段"))}
        resolved = {(r["订单分析代际名"], iso_day(r["日期"]), field): (r.get(label), DAILY_SHEET + "｜字段来源")
                    for r in resolved_daily for field, label in (("gross", "大定"), ("net", "留存大定"), ("lock", "交车锁单"))}
    periods = {(model, period) for model, period, _ in weekly}
    for model, day, _ in {*daily, *resolved}:
        parsed = date.fromisoformat(day)
        year, week, _ = parsed.isocalendar()
        periods.add((model, f"{year % 100:02d}WK{week:02d}"))
    rows, missing_split = [], []
    gaps = PriorityLog(WEEKLY_SHEET)
    week_fields = {"gross": "大定", "net": "留存大定", "lock": "交车锁单"}
    current_week_start = (today - timedelta(days=today.weekday())).isoformat()
    current_updated = {}
    for entries in (daily, resolved):
        for (model, day, _), entry in entries.items():
            if entry[0] is not None and current_week_start <= day <= today.isoformat():
                current_updated.setdefault(model, set()).add(day)
    for model, period in sorted(periods):
        target = targets.get(model, {})
        bounds = _iso_week_bounds(period)
        if not bounds:
            continue
        week_dates = [bounds[0] + timedelta(days=i) for i in range(7)]
        dates_by_stage = {}
        for day in week_dates:
            dates_by_stage.setdefault(daily_launch_stage(target, day), []).append(day)
        if bounds[0] > today:
            # Preserve explicit future source observations, without filling
            # unobserved days or making them eligible completed-week references.
            stage = "/".join(dates_by_stage)
            entries = [weekly.get((model, period, field), (None, None)) for field in ("gross", "net", "lock")]
            if any(entry[0] is not None for entry in entries):
                rows.append([model, period, stage, datetime.combine(bounds[0], datetime.min.time()),
                             datetime.combine(bounds[1], datetime.min.time()),
                             *[e[0] for e in entries], *[e[1] for e in entries], False])
            continue
        if len(dates_by_stage) == 1 and next(iter(dates_by_stage)) in {"首销前", "阶段未知"}:
            start, end = bounds[0], min(bounds[1], today)
            values, sources = [], []
            for field in week_fields:
                raw = weekly.get((model, period, field))
                by_day = [resolved.get((model, (start+timedelta(days=i)).isoformat(), field)) or
                          daily.get((model, (start+timedelta(days=i)).isoformat(), field))
                          for i in range((end-start).days+1)]
                complete = all(entry and entry[0] is not None for entry in by_day)
                value, source = (sum(entry[0] for entry in by_day), DAILY_SHEET + "（by天汇总）") if complete else raw or (None, None)
                if not complete and value is not None:
                    gaps.missing(model, next(iter(dates_by_stage)), week_fields[field], "逐日汇总", "选配比例分析·by周", period)
                values.append(value)
                sources.append(source)
            if any(v is not None for v in values):
                rows.append([model, period, next(iter(dates_by_stage)),
                             datetime.combine(start, datetime.min.time()), datetime.combine(end, datetime.min.time()),
                             *values, *sources, False])
            continue
        # Use the same calendar as the daily sheet. A parent can leave and
        # re-enter first sale in one week when editions launch separately.
        for stage, stage_dates in dates_by_stage.items():
            if stage not in {"首销", "平销"}:
                continue
            days = [d for d in stage_dates if d <= today]
            if bounds[0] <= today <= bounds[1]:
                observed = [d for d in days if d.isoformat() in current_updated.get(model, ())]
                if observed:
                    days = [d for d in days if d <= observed[-1]]
            if not days:
                continue
            start, end = days[0], days[-1]
            stage_split = len(stage_dates) < 7
            whole = len(days) == 7
            values, sources = [], []
            stage_gaps = []
            for field in week_fields:
                if stage == "平销" and target.get("secondary_generation") and field == "gross":
                    values.append(None)
                    sources.append(None)
                    continue
                values_by_day = []
                for current in days:
                    key = (model, current.isoformat(), field)
                    if stage == "首销" and target.get("_editions"):
                        candidates = [resolved.get(key)]
                    elif stage == "首销":
                        candidates = [resolved.get(key), daily.get(key)]
                    else:
                        candidates = [daily.get(key)]
                        if (model, current.isoformat()) in flat_daily:
                            # Only use an edition's resolved flat-sales observations.
                            candidates.append(resolved.get(key))
                    values_by_day.append(next((c for c in candidates if c is not None and c[0] is not None), None))
                valid_days = all(c is not None for c in values_by_day)
                raw_week = weekly.get((model, period, field)) if whole or (stage == "平销" and not stage_split) else None
                prefer_week = stage == "平销" and not stage_split
                has_week = raw_week is not None and raw_week[0] is not None
                if prefer_week and not has_week:
                    stage_gaps.append((week_fields[field], "选配比例分析·by周", "逐日汇总" if valid_days else None))
                elif not prefer_week and not valid_days:
                    stage_gaps.append((week_fields[field], "逐日汇总", "选配比例分析·by周" if has_week else None))
                if stage == "平销" and raw_week is not None and raw_week[0] is not None:
                    value, source = raw_week
                elif valid_days:
                    value = sum(c[0] for c in values_by_day)
                    source = "、".join(dict.fromkeys(str(c[1] or "") for c in values_by_day)) + "（by天汇总）"
                elif raw_week is not None:
                    value, source = raw_week
                else:
                    value, source = None, "by天不完整，未补估"
                    if stage_split and (model, period, field) in weekly:
                        missing_split.append((model, period, stage, field))
                values.append(value)
                sources.append(source)
            if any(value is not None for value in values) or any((model, period, field) in weekly for field in ("gross", "net", "lock")):
                for label, preferred, actual in stage_gaps:
                    gaps.missing(model, stage, label, preferred, actual, period)
                rows.append([model, period, stage, datetime.combine(start, datetime.min.time()), datetime.combine(end, datetime.min.time()), *values, *sources, False])
    gaps.emit()
    if missing_split:
        for model, period, stage, field in missing_split:
            label = {"gross": "大定", "net": "留存大定", "lock": "交车锁单"}.get(field, field)
            LOGGER.warning("[周阶段切分] 代际=%s | 周期=%s | 阶段=%s | 字段=%s | 原因=缺少拆分所需完整日数据 | 处理=相关字段留空，不补估",
                           model, period, stage, label)
    return rows


def audit_source_retention(workbook, raw_profiles, progress_denominators=None, *, shared_day_cancels=None,
                           mix_daily=None):
    """Check source facts survived writing, without reselecting source priority.

    Lower-priority conflicts may legitimately change a value, but cannot make
    a known in-window field disappear. Derived quantity tables must match the
    selected day facts. This is independent of eligibility for web prediction.
    """
    from core.forecast_summary import MASTER_SHEET, D12_SHEET, LAUNCH_HOURLY_SHEET, ORDER_FIELDS, DAILY_FIELD_LABELS, iso_day, calendar_day
    valid = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v >= 0
    masters = {r.get("订单分析代际名"): r for r in table_records(workbook, MASTER_SHEET)}
    daily = {(r.get("订单分析代际名"), iso_day(r.get("日期"))): r for r in table_records(workbook, DAILY_SHEET)}
    hourly = {(r.get("订单分析代际名"), iso_day(r.get("日期")), r.get("小时")): r
              for r in table_records(workbook, LAUNCH_HOURLY_SHEET)}
    issues = {}
    def missing(model, sheet, field, day):
        if sheet == DAILY_SHEET:
            field = DAILY_FIELD_LABELS.get(field, field)
        issues.setdefault((model, sheet, field), set()).add(day)
    # The mix has already resolved independent sheets vs. parent breakdowns.
    # Check that the final, renamed daily table retained those exact counts.
    for (model, day, field), (value, _) in (mix_daily or {}).items():
        master = masters.get(model, {})
        if not master.get("secondary_generation") or field not in ("net", "lock") or not valid(value):
            continue
        cutoff = calendar_day(master.get("首销结束"))
        if not cutoff or day <= cutoff:
            continue
        saved = daily.get((model, day), {})
        label = ORDER_FIELDS[field]
        if not has_flat_sales_metrics(saved.get("订单阶段")) or saved.get(label) != value:
            missing(model, DAILY_SHEET, "平销" + label + "未同步", day)
    for profile in raw_profiles or []:
        model = profile["model"]
        master = masters.get(model)
        if master is None:
            continue
        for day in profile.get("hourly_days", []):
            for hour in day.get("hours", []):
                stamp = iso_day(day.get("date"))
                saved = hourly.get((model, stamp, hour.get("hour")), {})
                for field, label in (("gross", "小时大定"), ("small_to_big", "小时小转大"),
                                     ("direct", "小时直接大定"), ("lock", "小时交车锁单")):
                    if valid(hour.get(field)) and not valid(saved.get(label)):
                        missing(model, LAUNCH_HOURLY_SHEET, label, f"{stamp} {hour.get('hour'):02d}时")
        start, end = iso_day(master.get("首销开始")), iso_day(master.get("首销结束"))
        for row in profile.get("days", []):
            day = iso_day(row.get("date"))
            if not calendar_day(day) or (start and end and not start <= day <= end):
                continue  # Launch facts do not own post-launch order quantities.
            saved = daily.get((model, day), {})
            for field, label in ORDER_FIELDS.items():
                if valid(row.get(field)) and not valid(saved.get(label)):
                    missing(model, DAILY_SHEET, label, day)
        edition_window = (master.get("secondary_generation") and calendar_day(start)
                          and calendar_day(end) and start <= end)
        for row in profile.get("cancel_days", []):
            day = iso_day(row.get("date"))
            if edition_window and day > end:
                continue  # Daily rows for a flat-sales edition retain only net orders and locks.
            if day == start and not calendar_day(master.get("小订结束")):
                continue  # The relationship of the two windows is unknown.
            if calendar_day(day) and valid(row.get("daily_cancel")) and not valid(daily.get((model, day), {}).get("退订数量")):
                missing(model, DAILY_SHEET, "退订数量", day)
    quantities = {name: {r.get("订单分析代际名") or r.get("传播名"): r for r in table_records(workbook, name)}
                  for name in ("小转大当日数量", "直接大定当日数量", GROSS_DAILY_SHEET, LAUNCH_CANCEL_DAILY_SHEET, SMALL_CANCEL_DAILY_SHEET)}
    for (model, day), (column, expected) in (shared_day_cancels or {}).items():
        selected = daily.get((model, day), {}).get("退订数量")
        if expected is None:
            expected = selected  # Both curves must retain the same report fallback, including zero.
        elif selected != expected:
            missing(model, DAILY_SHEET, "退订数量", day)
        for sheet, field in ((SMALL_CANCEL_DAILY_SHEET, column), (LAUNCH_CANCEL_DAILY_SHEET, "D1")):
            if quantities[sheet].get(model, {}).get(field) != expected:
                missing(model, sheet, "小订末日退订未同步", field)
    metrics = {r.get("订单分析代际名"): r for r in table_records(workbook, D12_SHEET)}
    curves = {name: {r.get("订单分析代际名") or r.get("传播名"): r for r in table_records(workbook, name)}
              for name in ("小转大累计完成度", "直接大定累计完成度", GROSS_PROGRESS_SHEET, "累计小订转化率", LAUNCH_CANCEL_SHEET)}
    for model, master in masters.items():
        start, end = calendar_day(master.get("首销开始")), calendar_day(master.get("首销结束"))
        if not start or not end or end < start:
            continue
        start, end = date.fromisoformat(start), date.fromisoformat(end)
        selected = [daily.get((model, (start+timedelta(days=i)).isoformat()), {}) for i in range((end-start).days+1)]
        for i, row in enumerate(selected, 1):
            for label, sheet in (("小转大", "小转大当日数量"), ("直接大定", "直接大定当日数量"), ("大定", GROSS_DAILY_SHEET), ("退订数量", LAUNCH_CANCEL_DAILY_SHEET)):
                expected = row.get(label)
                saved = quantities[sheet].get(model, {}).get(f"D{i}")
                if (valid(expected) or label == "退订数量") and saved != expected:
                    missing(model, sheet, "日数量未同步", f"D{i}")
            if i <= 2:
                for label, suffix in (("小转大", "小转大"), ("直接大定", "直接大"), ("大定", "大定"), ("退订数量", "退订")):
                    if valid(row.get(label)) and metrics.get(model, {}).get(f"D{i}{suffix}") != row[label]:
                        missing(model, D12_SHEET, f"{suffix}未同步", f"D{i}")
        for label, total in (("小转大", "总小转大"), ("直接大定", "总直接大定"), ("大定", "总大定"),
                             ("留存大定", "首销期留存大定"), ("交车锁单", "首销期锁单"), ("退订数量", CANCEL_TOTAL)):
            if all(valid(row.get(label)) for row in selected) and not valid(master.get(total)):
                missing(model, MASTER_SHEET, total, end.isoformat())
        for ratio, numerator, denominator in (("小订转化率", "总小转大", "总小订"),
                (CANCEL_RATE, CANCEL_TOTAL, "总小订")):
            if valid(master.get(numerator)) and valid(master.get(denominator)) and master[denominator] > 0 and not valid(master.get(ratio)):
                missing(model, MASTER_SHEET, ratio, end.isoformat())
        for sheet, label, denominator in (("小转大累计完成度", "小转大", "总小转大"),
                ("直接大定累计完成度", "直接大定", "总直接大定"),
                (GROSS_PROGRESS_SHEET, "大定", "总大定"),
                ("累计小订转化率", "小转大", "总小订"), (LAUNCH_CANCEL_SHEET, "退订数量", "总小订")):
            base = (progress_denominators or {}).get(model, master).get(denominator)
            if not valid(base) or base <= 0:
                continue
            if progress_denominators is None and denominator != "总小订" and not all(valid(row.get(label)) for row in selected):
                # Partial day totals in the master do not establish a completion denominator.
                if not any(valid(curves[sheet].get(model, {}).get(f"D{i}")) for i in range(1, len(selected)+1)):
                    continue
            for i, row in enumerate(selected, 1):
                if not valid(row.get(label)):
                    break  # No invented cumulative value across an unknown gap.
                if not valid(curves[sheet].get(model, {}).get(f"D{i}")):
                    missing(model, sheet, "已有日量和分母但比例为空", f"D{i}")
    return [f"[汇总完整性校验失败] 代际={model} | Sheet={sheet} | 字段={field} | 范围={compact_diagnostic_ranges(sorted(days))} | 原因=已识别真实数未保留或关联表未同步"
            for (model, sheet, field), days in issues.items()]


def audit_final_forecast(workbook, today, data=None, raw_profiles=None):
    """Diagnose the selected visible values, not gaps in one preliminary source."""
    from core.forecast_summary import MASTER_SHEET, ORDER_FIELDS, iso_day
    from core.model_identity import has_reservation
    from modules.sales_forecast import _profile_hard_errors, _forecast_stage, _as_date, _optional_count
    masters = table_records(workbook, MASTER_SHEET)
    lookup = {(row.get("订单分析代际名"), iso_day(row.get("日期"))): row
              for row in table_records(workbook, DAILY_SHEET) if row.get("订单分析代际名") and row.get("日期")}
    by_model = {}
    for (name, day), row in lookup.items():
        by_model.setdefault(name, []).append((day, row))
    for rows in by_model.values():
        rows.sort(key=lambda pair: pair[0])
    maintained = {target["name"]: target for target in (data or {}).get("targets", [])}
    messages = []
    valid = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v >= 0
    for master in masters:
        model = master.get("订单分析代际名") or master.get("历史传播名")
        if not model:
            continue
        start, end = _as_date(master.get("首销开始")), _as_date(master.get("首销结束"))
        stage = _forecast_stage(start, end, master.get("首销天数"), today)
        target = {**maintained.get(model, {}), "name": model, "stage": stage["key"],
                  "launch_date": stage["launch_date"], "end_date": stage["end_date"], "days": stage["days"],
                  "has_small": has_reservation(master),
                  "small_start_date": iso_day(master.get("小订开始")), "small_end_date": iso_day(master.get("小订结束"))}
        days = [{"date": day, **{field: row.get(column) for field, column in ORDER_FIELDS.items()}}
                for day, row in by_model.get(model, [])
                if start and day >= start.isoformat() and (not end or day <= end.isoformat())]
        errors = _profile_hard_errors(target, {"model": model, "days": days}, today)
        if errors:
            messages.append(f"[销量预测条件不足] 预测对象={model} | 阶段={stage['label']} | 原因={'；'.join(errors)} | 影响=首销预测条件受限，保留已知实际；请核对原始来源")
        if target["has_small"]:
            small_start, small_end = _as_date(master.get("小订开始")), _as_date(master.get("小订结束"))
            if small_start and small_end and small_end >= small_start and small_start < today:
                finish = min(small_end, today-timedelta(days=1))
                values, missing = [], []
                for index in range((finish-small_start).days+1):
                    day = (small_start+timedelta(days=index)).isoformat()
                    value = lookup.get((model, day), {}).get("小订数量")
                    values.append(value)
                    if not valid(value):
                        missing.append(index+1)
                if missing:
                    labels = compact_diagnostic_ranges(f'D{i}' for i in missing)
                    messages.append(f"[销量预测条件不足] 预测对象={model} | 阶段=小订 | 原因=已结束日小订数量缺失或无效：{labels}（共{len(missing)}天） | 影响=小订预测条件受限，其他阶段独立检查；请核对原始来源")
                elif small_end < today and values and valid(master.get("总小订")) and abs(sum(values)-master["总小订"]) > 1:
                    messages.append(f"[销量预测口径差异] 代际={model} | 范围={small_start}~{small_end} | 最终总小订={master['总小订']}，多来源逐日合计={sum(values)} | 处理=保留既有优先级，请核对原始来源的统计口径")
        if end and end < today:
            required = ["首销期留存大定", "首销期锁单"]
            if target["has_small"]:
                required += ["总小转大", "小订转化率", "总直接大定", "直接大定占比", CANCEL_TOTAL, CANCEL_RATE]
            missing = [field for field in required if not valid(master.get(field))]
            if missing:
                locations = []
                raw = next((p for p in (raw_profiles or []) if p.get("model") == model), {})
                for key, label in (("day_source", "by天"), ("hour_source", "by时"), ("cancel_source", "退订")):
                    source = raw.get(key) or {}
                    if source:
                        locations.append(f"{label}={source.get('file')}/{source.get('sheet')}")
                for field, label, terminal in (("small_to_big", "小转大", "总小转大"), ("direct", "直接大定", "总直接大定"), ("lock", "交车锁单", "首销期锁单")):
                    if not start or (terminal not in missing and field not in raw.get("_launch_day_inputs", {})):
                        continue
                    absent = [f"D{i+1}" for i in range((end-start).days+1)
                              if not valid(lookup.get((model, (start+timedelta(days=i)).isoformat()), {}).get(label))]
                    if not absent and terminal not in missing:
                        continue
                    locations.append(f"{label}缺日={compact_diagnostic_ranges(absent) or '无'}")
                    if f'D{(end-start).days+1}' in absent:
                        inputs = raw.get('_launch_day_inputs', {})
                        stamps, periods = inputs.get('dates', []), inputs.get('periods', [])
                        final_label = f'D{(end-start).days+1}'
                        indices = [i for i in range(max(len(stamps), len(periods)))
                                   if (i < len(stamps) and _as_date(stamps[i]) == end)
                                   or (i < len(periods) and str(periods[i]).strip().upper() == final_label)]
                        probes = []
                        values = inputs.get(field, [])
                        for i in indices:
                            col = get_column_letter(i+2)
                            stamp = stamps[i] if i < len(stamps) else None
                            value = values[i] if i < len(values) else None
                            probes.append(f"{col}{inputs.get('date_row') or '?'}日期={stamp!r}→{iso_day(_as_date(stamp)) or '不可解析'}，"
                                          f"{col}{inputs.get('field_rows', {}).get(field) or '?'}原值={value!r}→解析值={_optional_count(values, i)!r}")
                        if inputs:
                            latest = max((d for stamp in stamps if (d := _as_date(stamp))), default=None)
                            locations.append(f"{label}末日源列={'；'.join(probes) if probes else '未找到末日日期或'+final_label+'列'}"
                                             f"（源表最后可解析日期={iso_day(latest) or '无'}）")
                if CANCEL_TOTAL in missing:
                    cancellations = raw.get('cancel_days', [])
                    last = max(cancellations, key=lambda r: r.get('date') or '', default={})
                    terminal = next((r for r in cancellations if r.get('date') == iso_day(end)), {})
                    locations.append(f"退订末日={iso_day(end)}：当日={terminal.get('daily_cancel')!r}，累计={terminal.get('cancel')!r}"
                                     f"（源表最后可解析日期={last.get('date') or '无'}）")
                detail = f" | 取数定位={'；'.join(locations)}" if locations else ""
                messages.append(f"[预测历史参考缺项] 代际={model} | 阶段=首销已结束 | 首销窗口={iso_day(start)}~{iso_day(end)} | 缺失字段={'、'.join(missing)} | 已检查来源={master.get('订单来源文件') or '未匹配'}{detail} | 影响=仅对应历史指标不可用，保留已知数量，不停止其他有效预测")
    for message in messages:
        LOGGER.warning("%s", message)
    return messages


def append_forecast_views(path, as_of_date, workbook=None, *, campaign_gross_sources=None, shared_day_cancels=None):
    """Resolve sources once, then write only the visible forecast domain tables."""
    from modules.sales_forecast import SalesForecastModule
    from core.models import Subject

    module = SalesForecastModule()
    module.summary_path = path
    module.as_of_date = date.fromisoformat(as_of_date) if as_of_date else None
    owns_workbook = workbook is None
    book = load_workbook(path) if owns_workbook else workbook
    with summary_scope(path, workbook=book) as summary:
        dashboard = module._build_from_sources(summary["store"], Subject("summary", "鸿蒙智行", "group"))
        if dashboard is None:
            raise ValueError("汇总未生成有效销量预测数据，请检查原始历史基准")
        mix_daily = {}
        weekly_rows = forecast_weekly_orders(summary["store"], dashboard, module.as_of_date or date.today(), mix_daily, collect_only=True)
    data = dashboard.views["week"]["pages"]["预测方案"]["workspace"]["data"]
    data["mix_daily"] = mix_daily
    data["campaign_gross_sources"] = campaign_gross_sources or {}
    data["reference_daily"] = {
        name: {row[0]: list(row[1:]) for row in book[name].iter_rows(min_row=2, values_only=True) if row[0]}
        for name in ("小转大当日数量", "直接大定当日数量", GROSS_DAILY_SHEET, LAUNCH_CANCEL_DAILY_SHEET, SMALL_CANCEL_DAILY_SHEET) if name in book.sheetnames
    }

    def emit(name, headers, rows, percent_headers=None):
        if name in book.sheetnames:
            del book[name]
        write_rows(book, name, headers, rows, "ForecastDetail", percent_headers)
        fit_summary_columns(book[name])
        book[name].freeze_panes = "C2"

    compact_source_sheets(book)
    denominators = public_forecast_tables(book, data, emit, weekly_rows, module.as_of_date or date.today(), getattr(module, "summary_raw_profiles", None),
        weekly_builder=lambda rows: forecast_weekly_orders(None, dashboard, module.as_of_date or date.today(), resolved_daily=rows))
    normalize_public_names(book, data, emit)
    raw_profiles = getattr(module, "summary_raw_profiles", [])
    retention_errors = audit_source_retention(book, raw_profiles, denominators, shared_day_cancels=shared_day_cancels,
                                              mix_daily=mix_daily)
    if retention_errors:
        for message in retention_errors:
            LOGGER.error("%s", message)
        raise ValueError(f"销量汇总完整性校验失败（{len(retention_errors)}组），已阻止覆盖正式文件；请查看上方定位")
    LOGGER.info("[汇总完整性校验] 已通过：首销源日量保留、二级平销选配数量同步、Dn/D1D2同步及可计算终值/比例无漏写；参考资格不影响已知值保存")
    audit_final_forecast(book, module.as_of_date or date.today(), data, raw_profiles)
    sheet_count = len(book.sheetnames)
    if owns_workbook:
        book.save(path)
        book.close()
    return sheet_count



def normalize_public_names(book, data, emit):
    """Persist only generation/campaign identities; old labels are read adapters."""
    parents = {r["name"]: (r.get("primary_generation") or r["name"], r.get("secondary_generation") or "")
               for r in data.get("targets", [])}
    masters = table_records(book, "车型基本信息")
    for record in masters:
        if record.get("primary_generation"):
            parents[stage_name(record)] = (record["primary_generation"], record.get("secondary_generation") or "")

    def identity(row):
        if row.get("代际名") and "二级代际名" in row:
            return row["代际名"], row.get("二级代际名") or ""
        event = str(row.get("历史传播名") or row.get("传播名") or row.get("订单分析代际名") or "")
        fallback = str(row.get("订单分析代际名") or row.get("代际名") or event)
        return parents.get(event, parents.get(fallback, (fallback, "")))

    releases = {}
    undated = ("", -1)
    for record in masters:
        day = calendar_day(record.get("首销开始"))
        if day:
            hour = record.get("首销开始小时")
            release = (day, hour if type(hour) in (int, float) and hour in range(24) else -1)
            model = identity(record)
            releases[model] = max(releases.get(model, undated), release)
    identity_headers = {"传播名", "历史传播名", "订单分析代际名", "代际名", "二级代际名", "映射状态", "原始表简称/别名"}
    for sheet in list(book.worksheets):
        values = list(sheet.iter_rows(values_only=True))
        if not values:
            continue
        headers = [str(v or "") for v in values[0]]
        dated_detail = sheet.title in (SMALL_HOURLY_SHEET, LAUNCH_HOURLY_SHEET, DAILY_SHEET, WEEKLY_SHEET)
        if not set(headers) & {"传播名", "历史传播名", "订单分析代际名"} and not (dated_detail and "代际名" in headers):
            continue
        remaining = [(i, h) for i, h in enumerate(headers) if h not in identity_headers]
        remaining.sort(key=lambda col: "来源" in col[1] or "说明" in col[1])
        output = []
        for values in values[1:]:
            row = dict(zip(headers, values))
            primary, secondary = identity(row)
            if not primary:
                continue  # Formatting-only rows are not forecast identities.
            output.append([primary, secondary or None, *[values[i] if i < len(values) else None for i, _ in remaining]])
        if dated_detail:
            output.sort(key=lambda row: releases.get((row[0], row[1] or ""), undated), reverse=True)
        # Identity normalization must preserve formats on Dn progress columns.
        percent_headers = {headers[cell.column - 1] for row in sheet.iter_rows(min_row=2, max_row=2)
                           for cell in row if "%" in cell.number_format}
        emit(sheet.title, ["代际名", "二级代际名", *[h for _, h in remaining]], output,
             {h for _, h in remaining if h in percent_headers or h in PERCENT_FIELDS or h.endswith("率") or "占比" in h})


def compact_source_sheets(workbook):
    """Replace copied source worksheets with a concise source-to-summary index."""
    source_records = list(workbook[INDEX_SHEET].iter_rows(min_row=2, values_only=True))
    grouped = defaultdict(list)
    headers = [cell.value for cell in workbook[INDEX_SHEET][1]]
    range_columns = [headers.index(label) if label in headers else None
                     for label in ("文件数据开始日期", "文件数据结束日期")]
    source_ranges = {}
    for record in source_records:
        source_ranges.setdefault((record[0], record[1]),
                                 [record[column] if column is not None and column < len(record) else None
                                  for column in range_columns])
    for kind, filename, original, *_ in source_records:
        grouped[(kind, filename)].append(original)
    for sheet in list(workbook.worksheets):
        if sheet.title.startswith("源_") or sheet.title in {
            "阶段汇总", "车型汇总", "小订by天", "小订进度", "总大定当日数量", GROSS_DAILY_SHEET, LAUNCH_CANCEL_DAILY_SHEET, SMALL_CANCEL_DAILY_SHEET,
        }:
            workbook.remove(sheet)
    workbook.remove(workbook[INDEX_SHEET])

    def destinations(kind, filename):
        if kind == "历史":
            return "预测基准总表、首销参考曲线、小订及退订逐日"
        if kind == "映射":
            return "车型基本信息（含当前阶段）"
        if "小订退订分析" in filename:
            return "车型基本信息、小订及退订逐日、当前小订分时、当前订单逐日"
        if "小订选配比例" in filename:
            return "车型基本信息、小订及退订逐日"
        if "首销期订单节奏" in filename:
            return "当前订单逐日、当前首销分时"
        if "锁单选配比例" in filename:
            return "当前订单逐日"
        return "当前订单汇总"

    def content_summary(kind, filename):
        if kind == "历史":
            return "车型阶段汇总和逐日小订"
        if kind == "映射":
            return "车型名称、别名和车型属性"
        if "小订退订分析" in filename:
            return "日度退订、选配退订和小订分时"
        if "小订选配比例" in filename:
            return "代际小订逐日数量"
        if "首销期订单节奏" in filename:
            return "首销逐日和首销分时订单节奏"
        if "锁单选配比例" in filename:
            return "平销交车锁单逐日和逐周数据"
        return "当前订单数据"

    rows = [
        [kind, filename, len(names), content_summary(kind, filename), destinations(kind, filename),
         *source_ranges[(kind, filename)]]
        for (kind, filename), names in grouped.items()
    ]
    write_rows(
        workbook,
        INDEX_SHEET,
        ["来源类型", "原始文件", "原始Sheet数", "包含内容", "汇总位置", "文件数据开始日期", "文件数据结束日期"],
        rows,
        "ForecastSources",
    )
    fit_summary_columns(workbook[INDEX_SHEET])


def reorder_summary_sheets(workbook):
    """Keep a stable, readable progression without changing any source values."""
    first = [
        *PUBLIC_SHEET_ORDER,
        "汇总说明", "字段说明", "车型基本信息", "数据来源目录",
        "小订及退订逐日", "当前小订分时", "当前订单逐日", "当前首销分时",
        "预测基准总表",
        "小转大当日数量", "直接大定当日数量", GROSS_DAILY_SHEET, LAUNCH_CANCEL_DAILY_SHEET,
        "小转大累计完成度", "直接大定累计完成度", GROSS_PROGRESS_SHEET, "累计小订转化率",
        "累计直接大定占比", "每日直接大定占比",
        "阶段汇总", "小订进度", "车型汇总", "小订by天",
    ]
    existing = {sheet.title: sheet for sheet in workbook.worksheets}
    ordered = [existing[name] for name in dict.fromkeys(first) if name in existing]
    group_order = {"源_小订": 0, "源_首销": 1, "源_平销": 2, "源_其他": 3}
    raw_sheets = [sheet for sheet in workbook.worksheets if sheet.title.startswith("源_")]
    raw_sheets.sort(key=lambda sheet: (
        next((rank for prefix, rank in group_order.items() if sheet.title.startswith(prefix)), 9),
        sheet.title,
    ))
    ordered.extend(raw_sheets)
    if INDEX_SHEET in existing and existing[INDEX_SHEET] not in ordered:
        ordered.append(existing[INDEX_SHEET])
    remaining = [sheet for sheet in workbook.worksheets if sheet not in ordered]
    workbook._sheets = ordered + remaining


# Only malformed generated content is recoverable here. Filesystem/permission
# failures and errors reading the original inputs must still fail the refresh.
SUMMARY_FORMAT_ERRORS = (BadZipFile, ZlibError, EOFError, KeyError, SyntaxError, ValueError, TypeError)


def summary_is_current(source, output, mapping, orders_dir, as_of_date):
    if not output_is_current(source, output, mapping):
        return False
    # Own the handle even when openpyxl fails before returning a workbook;
    # Windows must be able to replace the damaged derived file afterwards.
    with output.open("rb") as handle:
        try:
            book = load_workbook(handle, read_only=True, data_only=True)
        except SUMMARY_FORMAT_ERRORS as exc:
            LOGGER.warning("[销量汇总损坏] 文件=%s | %s: %s | 处理=从原始来源重新生成",
                           output, type(exc).__name__, exc)
            return False
        try:
            if GUIDE_SHEET not in book.sheetnames or DAILY_SHEET not in book.sheetnames:
                return False
            identifier = book.properties.identifier
        finally:
            book.close()
    if not isinstance(identifier, str):
        return False
    return identifier == forecast_signature(source, mapping, orders_dir, as_of_date,
                                            legacy=not identifier.startswith("v2:"))


def resolve_source_path(requested: Path) -> Path:
    if requested.exists():
        return requested
    raise FileNotFoundError(f"找不到小订与首销来源：{requested}，请核对数据目录或显式指定的来源文件。")


def output_is_current(source: Path, output: Path, mapping: Path) -> bool:
    """Fast input and ZIP sanity check; calculation content is checked in the workbook signature."""
    if not output.exists() or output.stat().st_size < 4:
        return False
    try:
        with output.open("rb") as handle:
            if handle.read(4) != b"PK\x03\x04":
                return False
        output_time = output.stat().st_mtime_ns
        dependencies = (source, mapping)
        # Draft edits change SQLite mtimes. The workbook signature checks the published revision and data.
        return all(path.exists() and (is_edition(path) or path.stat().st_mtime_ns <= output_time)
                   for path in dependencies)
    except OSError:
        return False


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="汇总小订、首销、平销历史及当前真实订单")
    parser.add_argument("--export-excel", action="store_true", help="仅从已发布的销量汇总数据库导出 Excel")
    parser.add_argument("--orders", type=Path, default=DEFAULT_ORDERS, help="当前订单Excel目录")
    parser.add_argument("--as-of-date", default="", help="复盘日期YYYY-MM-DD，默认运行当天")
    parser.add_argument("--source", type=Path, default=published_path(), help="小订与首销数据库、历史发布快照或原始工作簿")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="二次处理输出文件")
    parser.add_argument("--campaign-revision", type=int, help="读取指定的已发布修订")
    parser.add_argument("--mapping", type=Path, default=DEFAULT_MAPPING, help="默认从整理表第一个Sheet读取代际名、二级代际名和属性；显式指定时兼容旧映射文件")
    parser.add_argument("--force", action="store_true", help="忽略文件时间，强制重新生成二次处理文件")
    parser.add_argument("--debug", action="store_true", help="显示全部来源、冲突位置和诊断明细")
    return parser.parse_args()


def resolve_mapping_path(requested: Path) -> Path:
    if requested.exists():
        return requested
    if requested == DEFAULT_MAPPING:
        legacy = next((path for path in LEGACY_MAPPINGS if path.exists()), None)
        if legacy:
            LOGGER.info("[来源选择] 默认车型基本信息文件不存在，兼容使用旧文件名：%s", legacy.name)
            return legacy
    return requested


def configure_refresh_logging(debug: bool = False) -> None:
    """The CLI owns its process logging, even when a launcher configured it first."""
    level = logging.DEBUG if debug else logging.INFO
    logging.disable(logging.NOTSET)
    logging.basicConfig(level=level, format="[%(levelname)s] %(message)s", stream=sys.stdout, force=True)
    LOGGER.setLevel(level)
    LOGGER.disabled = False
    LOGGER.propagate = True


def main() -> int:
    reset_conflict_diagnostics()
    args = parse_args()
    configure_refresh_logging(args.debug)
    try:
        args.output = assert_summary_output(args.output)
        if getattr(args, "export_excel", False):
            export_excel(args.output)
            return 0
        args.source = resolve_source_path(args.source)
        if args.mapping == DEFAULT_MAPPING:
            args.mapping = args.source  # One integrated source, including custom --source.
        args.mapping = resolve_mapping_path(args.mapping)
        LOGGER.debug("原始历史文件: %s", args.source)
        LOGGER.debug("车型基本信息: %s", args.mapping)
        LOGGER.debug("汇总目标: %s", args.output)
        with campaign_batch(args.source, getattr(args, "campaign_revision", None)):
            return refresh_selected(args)
    except Exception:
        LOGGER.exception("刷新失败")
        return 1


def export_excel(output):
    """Export one verified SQLite snapshot without opening any upstream reports."""
    from core.summary_sqlite import open_workbook
    output = assert_summary_output(output)
    shared = forecast_summary_path(PROJECT_ROOT)
    if output.suffix.lower() != ".xlsx":
        raise ValueError("导出文件必须为 .xlsx")
    if output == shared and summary_excel(shared) is not None:
        raise ValueError("excel 模式已自动发布共享 Excel，请使用 --output 导出到其他位置")
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_name(f".{output.stem}.{uuid4().hex}.refreshing.xlsx")
    with publication_lock(shared):
        snapshot = open_workbook(forecast_database_path(PROJECT_ROOT), source_path=summary_excel(shared))
    with snapshot as batch:
        layout = batch.metadata.get("export_layout", {})
        book = Workbook()
        try:
            book.remove(book.active)
            for source in batch.worksheets:
                sheet = book.create_sheet(source.title)
                for row in source.iter_rows(values_only=True):
                    sheet.append(row)
                info = layout.get(source.title, {})
                style_sheet(sheet, {sheet.cell(1, col).value for col in info.get("percent", [])})
                fit_summary_columns(sheet)
                sheet.freeze_panes = info.get("freeze", "C2")
            with stage_excel(output, temporary, book):
                replace_summary(temporary, output)
        finally:
            book.close()
    LOGGER.info("已从销量汇总数据库导出 Excel：%s", output)


def refresh_selected(args):
    if summary_excel(args.output) is not None and args.output == forecast_summary_path(PROJECT_ROOT):
        cleanup_stale_refreshes(args.output)
    ensure_mapping(args.mapping, args.source)
    if not args.force and reuse_summary(args):
        LOGGER.info("销量数据汇总已是最新，跳过刷新：%s", summary_excel(args.output) or forecast_database_path(PROJECT_ROOT))
        LOGGER.info("[二级代际排查] 复用已有汇总，未重新解析选配表。运行刷新工具加 --force 可重新排查。")
        return 0
    build_secondary(args.source, args.output, args.mapping, args.orders, args.as_of_date)
    return 0


def reuse_summary(args):
    with ExitStack() as resources:
        database = paired_database(args.source, args.output, args.mapping)
        audit_day = date.fromisoformat(args.as_of_date) if args.as_of_date else date.today()
        if database is not None:
            from core.summary_sqlite import open_workbook, publish_workbook, SummaryExcelChanged
            resources.enter_context(publication_lock(args.output))
            signature = forecast_database_signature(args.source, args.mapping, args.orders, args.as_of_date)
            try:
                with open_workbook(database, source_path=summary_excel(args.output), signature=signature) as book:
                    audit_final_forecast(book, audit_day)
                    return True
            except FileNotFoundError:
                pass
            except SummaryExcelChanged:
                # The workbook is a derived export, never an independent input.
                LOGGER.info("销量汇总 Excel 与已发布批次不一致，将从原始来源重新生成")
                return False
            except (*SUMMARY_FORMAT_ERRORS, sqlite3.DatabaseError) as exc:
                LOGGER.info("销量数据库需更新：%s", exc)
            if summary_excel(args.output) is None:
                return False
        if not summary_is_current(args.source, args.output, args.mapping, args.orders, args.as_of_date):
            return False
        # read_only defers cell parsing. A readable workbook header does not
        # guarantee its cached daily tables can actually be consumed.
        handle = resources.enter_context(args.output.open("rb"))
        try:
            book = load_workbook(handle, read_only=True, data_only=True)
            resources.callback(book.close)
            audit_final_forecast(book, audit_day)
        except SUMMARY_FORMAT_ERRORS as exc:
            LOGGER.warning("[销量汇总损坏] 文件=%s | %s: %s | 处理=从原始来源重新生成",
                           args.output, type(exc).__name__, exc)
            return False
        if database is not None:
            metadata = forecast_page_metadata(book, args.orders, {})
            if forecast_database_signature(args.source, args.mapping, args.orders, args.as_of_date) != signature:
                raise ValueError("建立数据库期间订单输入已变化，请重新刷新")
            check_current_edition(args.source)
            publish_workbook(database, book, source_path=args.output, signature=signature, metadata=metadata)
            LOGGER.info("已根据当前销量汇总更新数据库：%s", database)
        return True


if __name__ == "__main__":
    raise SystemExit(main())
