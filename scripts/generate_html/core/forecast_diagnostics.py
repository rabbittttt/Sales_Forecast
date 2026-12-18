"""Log missing preferred inputs without changing which quantities are selected."""
from collections import defaultdict
from datetime import date, timedelta
import logging

from core.excel import compact_diagnostic_ranges
from core.forecast_calendar import has_flat_sales_metrics


LOGGER = logging.getLogger("sales_forecast_refresh")


class EditionMixLog:
    """Summarize validation by physical export, including merged year partitions."""

    def __init__(self, sheet, filename, field, *, dimension="版本"):
        self.field = field
        self.dimension = dimension
        self.sources = [f"{item.path.name}｜{original.title}"
                        for item, original in getattr(sheet, "_source_matches", ())]
        if not self.sources:
            self.sources = [f"{getattr(sheet, '_source_file', None) or filename}｜{sheet.title}"]
        self.columns = getattr(sheet, "_mix_column_sources", {})
        self.groups = defaultdict(set)
        self.examples = {}

    def record(self, column, period, model, status, detail=""):
        source = "、".join(self.sources[i] for i in sorted(self.columns.get(column, (0,))))
        key = model, source, status
        self.groups[key].add(period)
        if detail:
            self.examples.setdefault(key, f" | 示例={period} {detail}")

    def emit(self):
        if not self.groups:
            LOGGER.info("[二级代际排查] %s校验 | 指标=%s | 来源=%s | 无可校验的首销或平销日期列，请核对表头和首销窗口",
                        self.dimension, self.field, "、".join(self.sources))
        for key, periods in self.groups.items():
            model, source, status = key
            LOGGER.info("[二级代际排查] %s校验 | 代际=%s | 指标=%s | 来源=%s | 结果=%s | 列数=%d | 范围=%s%s",
                        self.dimension, model, self.field, source, status, len(periods), compact_diagnostic_ranges(periods),
                        self.examples.get(key, ""))


def log_edition_flat_days(targets, rows, origins, today):
    """Count missing dates even if neither metric produced a daily row."""
    for model, target in targets.items():
        try:
            first = date.fromisoformat(target["end_date"]) + timedelta(days=1)
        except (KeyError, TypeError, ValueError, OverflowError):
            LOGGER.info("[二级代际排查] 平销汇总 | 代际=%s | 首销结束日期无效，无法确定平销起点", model)
            continue
        last = today - timedelta(days=1)
        if first > last:
            LOGGER.info("[二级代际排查] 平销汇总 | 代际=%s | 平销起点=%s | 尚无已结束平销日", model, first)
            continue
        for year in range(first.year, last.year + 1):
            start, end = max(first, date(year, 1, 1)), min(last, date(year, 12, 31))
            for field in ("留存大定", "交车锁单"):
                missing, filled, observed = [], [], defaultdict(list)
                nonzero, total = 0, 0
                for day in _dates(start.isoformat(), end.isoformat(), last):
                    key = model, day
                    row = rows.get(key, {})
                    origin = origins.get(key, {}).get(field, "")
                    if not has_flat_sales_metrics(row.get("订单阶段")) or row.get(field) is None:
                        missing.append(day)
                    elif "省略日期按0" in origin:
                        filled.append(day)
                    else:
                        observed[origin or "来源未标记"].append(day)
                        nonzero += row[field] != 0
                        total += row[field]
                count = sum(map(len, observed.values()))
                LOGGER.info("[二级代际排查] 平销汇总 | 代际=%s | 指标=%s | 核对区间=%s～%s | 有数=%d天 | "
                            "省略补零=%d天 | 未写入=%d天 | 缺失日期=%s | 非零=%d天 | 原表零值=%d天 | 合计=%d",
                            model, field, start, end, count, len(filled), len(missing),
                            compact_diagnostic_ranges(missing) or "无", nonzero, count - nonzero, total)
                for source, dates in observed.items():
                    LOGGER.info("[二级代际排查] 平销取数 | 代际=%s | 指标=%s | 来源=%s | 日期=%s | 首日=%s 数量=%d",
                                model, field, source, compact_diagnostic_ranges(dates), dates[0], rows[model, dates[0]][field])
                if filled:
                    LOGGER.info("[二级代际排查] 省略补零 | 代际=%s | 指标=%s | 日期=%s",
                                model, field, compact_diagnostic_ranges(filled))


class PriorityLog:
    """Group gaps by generation, field and actual replacement, retaining every period."""

    def __init__(self, sheet):
        self.sheet = sheet
        self.groups = defaultdict(set)

    def missing(self, model, stage, field, preferred, actual, period):
        self.groups[model, stage, field, preferred, actual or "留空"].add(period)

    def emit(self):
        for (model, stage, field, preferred, actual), periods in self.groups.items():
            LOGGER.info("[第一优先级缺失] 代际=%s | Sheet=%s | 阶段=%s | 字段=%s | 首选=%s | 范围=%s | 结果=%s",
                        model, self.sheet, stage, field, preferred, compact_diagnostic_ranges(periods), actual)


def _dates(start, end, today):
    if start and end:
        first = date.fromisoformat(start)
        last = min(date.fromisoformat(end), today)
        for i in range((last - first).days + 1):
            yield (first + timedelta(days=i)).isoformat()


def _order_source(origin, rank):
    if "相邻日累计差分" in origin:
        return "首销期订单节奏·相邻日累计差分"
    if "分时补缺" in origin or "by时" in origin:
        return "首销期订单节奏·分时汇总"
    for name in ("锁单选配比例", "大定选配比例"):
        if name in origin:
            return name + "分析·by天"
    if rank in (1, 2):
        return "首销期订单节奏·by天"
    if rank == 3:
        return "选配比例分析·by天"
    return origin or "已选日量"


def log_daily_priorities(sheet, windows, rows, ranks, origins, today, *, editions=()):
    """Use the ranks and sources of the final cells, never re-read an input file."""
    log = PriorityLog(sheet)
    cutoff = today.isoformat()
    report = "小订退订分析·日度退订"
    rhythm = "首销期订单节奏·by天"
    for model, small_start, small_end, launch, finish, has_small in windows:
        if not model:
            continue

        def missing(day, stage, field, preferred, actual):
            if actual is not None or day < cutoff:
                log.missing(model, stage, field, preferred, actual, day)

        def check_cancel(day, stage, preferred):
            key = (model, day)
            value = rows.get(key, {}).get("退订数量")
            rank = ranks.get((*key, "退订数量"))
            if rank == 0:
                return
            if value is None:
                actual = None
            elif "相邻日累计差分" in origins.get(key, {}).get("退订数量", ""):
                actual = report + "（相邻日累计差分）"
            elif rank == 1 and day != launch:
                actual = "车型配置·小订期退订进度"
            else:
                actual = report
            if preferred != actual:
                missing(day, stage, "小订退订", preferred, actual)

        if has_small:
            for day in _dates(small_start, small_end, today):
                rank = ranks.get((model, day, "小订数量"))
                if rank != 0:
                    actual = {1: "小订选配比例分析·by天", 2: "小订退订分析·小订分时退订"}.get(rank)
                    missing(day, "小订", "小订", "车型配置·小订进度", actual)
                if not launch or day < launch or day == small_end == launch:
                    check_cancel(day, "小订", "车型配置·小订期退订进度")

        for day in _dates(launch, finish or launch, today):
            key = (model, day)
            row = rows.get(key, {})
            if has_small and day != launch:
                check_cancel(day, "首销", "车型配置·首销期退订进度")
            elif has_small and small_end and small_end != launch:
                check_cancel(day, "首销", report)
            for field in ("小转大", "直接大定", "大定", "留存大定", "交车锁单"):
                if field == "小转大" and not has_small:
                    continue
                rank = ranks.get((*key, field))
                if rank == 0:
                    continue
                origin = origins.get(key, {}).get(field, "")
                actual = _order_source(origin, rank) if row.get(field) is not None else None
                # The campaign has no daily net/lock series. Their first source is the rhythm report.
                preferred = {"留存大定": rhythm, "交车锁单": rhythm, "大定": "车型配置·大定日量（含小转大＋直接大定）"}.get(
                    field, "车型配置·" + field + "进度")
                if actual != preferred:
                    missing(day, "首销", field, preferred, actual)
    for key, row in rows.items():
        model, day = key
        if day > cutoff or not has_flat_sales_metrics(row.get("订单阶段")):
            continue
        for field in ("大定", "留存大定", "交车锁单"):
            if field == "大定" and model in editions:
                continue
            preferred = "锁单选配比例分析·by天" if field == "交车锁单" else "大定选配比例分析·by天"
            origin = origins.get(key, {}).get(field, "")
            if row.get(field) is None:
                if day < cutoff and any(row.get(f) is not None for f in ("大定", "留存大定", "交车锁单")):
                    log.missing(model, "平销", field, preferred, None, day)
            elif "选配比例" in origin:
                actual = _order_source(origin, 0)
                if actual != preferred:
                    log.missing(model, "平销", field, preferred, actual, day)
    log.emit()
