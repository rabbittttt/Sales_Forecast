"""Read-only, point-in-time views over the same published edition used by the dashboard."""
from __future__ import annotations

from collections import defaultdict
from datetime import date, timedelta
from math import isfinite

from core.forecast_calendar import has_flat_sales_metrics
from core.forecast_summary import (
    DAILY_SHEET, GUIDE_SHEET, LAUNCH_HOURLY_SHEET, MASTER_SHEET, SMALL_HOURLY_SHEET,
    WEEKLY_SHEET, WorkbookView, calendar_day, summary_scope, table_records,
)
from core.model_identity import stage_name, has_reservation, PRESALE_PRICE
from core.models import Subject
from core.summary_sqlite import Cell
from core.score_weights import read_weights
from modules.sales_forecast import SalesForecastModule


DAY = timedelta(days=1)
LAUNCH_DAILY = {'small_to_big': '小转大', 'direct': '直接大定', 'gross': '大定', 'lock': '交车锁单'}
METRICS = {'small_orders': '总小订', 'gross': '总大定', 'small_to_big': '总小转大', 'direct': '总直接大定',
           'lock': '首销期锁单'}
LAUNCH_OUTCOMES = {
    '总小转大', '小订转化率', '总大定', '总直接大定', '直接大定占比', '小订及首销期退订总数',
    '小订及首销期退订率', '首销期留存大定', '留存大定率', '首销期锁单', '留存大定到锁单率',
    '大定到锁单率', '总退订', '退订率', '首销阶段',
}
SMALL_TABLES = {'小订当日数量', '小订累计完成度', '小订期退订当日数量', '小订期累计退订率'}


def as_date(value):
    stamp = calendar_day(value)
    return date.fromisoformat(stamp) if stamp else None


def quantity(value):
    return type(value) in (float, int) and isfinite(value) and value >= 0


class Sheet:
    """Workbook reader interface. Rows are immutable and can be shared between cutoffs."""

    def __init__(self, title, header, rows):
        self.title, self.header, self.rows = title, header, rows
        self.max_row, self.max_column = len(rows) + 1, len(header)

    def iter_rows(self, min_row=1, max_row=None, values_only=False):
        end = min(len(self.rows) + 1, max_row if max_row is not None else self.max_row)
        for i in range(min_row - 1, end):
            row = self.header if i == 0 else self.rows[i - 1]
            yield row if values_only else tuple(map(Cell, row))

    def __getitem__(self, index):
        return next(self.iter_rows(index, index), ())


class Edition:
    def __init__(self, workbook):
        self.weight_settings = read_weights()
        sheets = []
        for sheet in workbook.worksheets:
            rows = sheet.iter_rows(values_only=True)
            sheets.append(Sheet(sheet.title, next(rows), list(rows)))
        self.book = WorkbookView(sheets)
        self.masters = {stage_name(r): r for r in table_records(self.book, MASTER_SHEET)}
        self.terminal_days = defaultdict(dict)
        self.daily = defaultdict(dict)
        self.weekly = defaultdict(dict)
        self.hourly = defaultdict(dict)
        self.launch_hours = defaultdict(dict)
        for r in table_records(self.book, DAILY_SHEET):
            model, day = stage_name(r), as_date(r['日期'])
            stage = str(r.get('订单阶段'))
            if has_flat_sales_metrics(stage):
                self._put(self.daily[model], day, r.get('交车锁单'))
            if '小订' in stage:
                self._put(self.terminal_days[model, 'small_orders'], day, r.get('小订数量'))
            if '首销' in stage.split('/'):
                for metric, column in LAUNCH_DAILY.items():
                    self._put(self.terminal_days[model, metric], day, r.get(column))
        for r in table_records(self.book, WEEKLY_SHEET):
            if r.get('订单阶段') == '平销' and '锁单选配比例' in str(r.get('锁单来源') or '').split('｜')[0]:
                self._put(self.weekly[stage_name(r)], (as_date(r['统计开始']), as_date(r['统计结束'])), r.get('交车锁单'))
        for r in table_records(self.book, SMALL_HOURLY_SHEET):
            point = self.hourly[stage_name(r), as_date(r['日期'])]
            self._put(point, r['小时'], r['小时小订'] if r.get('分时口径状态') == '有效' else None)
        for r in table_records(self.book, LAUNCH_HOURLY_SHEET):
            model, stamp = stage_name(r), as_date(r['日期'])
            for metric, column in LAUNCH_DAILY.items():
                self._put(self.launch_hours[model, stamp, metric], r['小时'], r.get('小时' + column))
        guide = table_records(self.book, GUIDE_SHEET)
        self.as_of = next(as_date(r.get('内容') or r.get('数据开始')) for r in guide if r.get('项目') == '数据判定日期')

    @staticmethod
    def _put(entries, key, value):
        entries[key] = value if key not in entries and quantity(value) else None

    def censored_book(self, cutoff, hour_end=None):
        # Intraday never makes that entire day's terminal or end-of-day
        # reference curves visible, even when it is the scheduled closing day.
        closed = cutoff if hour_end is None else cutoff - DAY
        settled = {'小订': set(), '首销': set()}
        master = self.book[MASTER_SHEET]
        masked = []
        for row in master.rows:
            record = dict(zip(master.header, row))
            name = stage_name(record)
            for prefix in ('小订', '首销'):
                start = as_date(record.get(prefix + '开始'))
                end = as_date(record.get(prefix + '结束'))
                if start and end and start <= end <= closed:
                    settled[prefix].add(name)
                elif prefix == '小订':
                    record.update(总小订=None, 小订参考总量有效=False)
                else:
                    record.update(dict.fromkeys(LAUNCH_OUTCOMES))
                    record.update(字段完整度=0, 首销参考终值有效=False)
                source = str(record.get(prefix + '开始小时来源') or '')
                hour = record.get(prefix + '开始小时')
                # The business day advances at close. Mask the price before
                # deriving any target, reference or parent-generation attributes.
                if prefix == '小订' and (not start or start > cutoff or (
                        start == cutoff and hour_end is not None and quantity(hour) and hour > hour_end)):
                    record[PRESALE_PRICE] = None
                if source.startswith('D1首个正数') and (not start or start > cutoff or
                        (start == cutoff and hour_end is not None and quantity(hour) and hour > hour_end)):
                    for suffix in ('开始小时', '开始小时来源', '发布时段'):
                        record[prefix + suffix] = None
            masked.append(tuple(record.get(key) for key in master.header))
        sheets = []
        for sheet in self.book.worksheets:
            if sheet.title == MASTER_SHEET:
                sheets.append(Sheet(sheet.title, sheet.header, masked))
                continue
            if sheet.title not in {DAILY_SHEET, SMALL_HOURLY_SHEET, LAUNCH_HOURLY_SHEET, WEEKLY_SHEET}:
                # D1/D2 features, quality and even D1 cumulative completion can
                # encode the final result. Preserve sheet identities (the page
                # needs them to create targets), but withhold derived features.
                if '代际名' not in sheet.header:
                    sheets.append(sheet)
                    continue
                known = settled['小订' if sheet.title in SMALL_TABLES else '首销']
                identity = {'代际名', '二级代际名', '历史传播名', '传播名'}
                rows = [row if stage_name(dict(zip(sheet.header, row))) in known
                        else tuple(v if k in identity else None for k, v in zip(sheet.header, row))
                        for row in sheet.rows]
                sheets.append(Sheet(sheet.title, sheet.header, rows))
                continue
            index = sheet.header.index('统计结束' if sheet.title == WEEKLY_SHEET else '日期')
            hour = sheet.header.index('小时') if sheet.title in {SMALL_HOURLY_SHEET, LAUNCH_HOURLY_SHEET} else None
            visible = []
            for row in sheet.rows:
                d = as_date(row[index])
                if not d:
                    continue
                if d < cutoff or (d == cutoff and (hour_end is None or
                        (hour is not None and type(row[hour]) is int and 0 <= row[hour] <= hour_end))):
                    visible.append(row)
            sheets.append(Sheet(sheet.title, sheet.header, visible))
        return WorkbookView(sheets)

    @property
    def cutoff(self):
        return (self.as_of - DAY).isoformat()

    def payload(self, cutoff, hour_end):
        business_day = cutoff if hour_end is not None else cutoff + DAY
        module = SalesForecastModule()
        module.set_config({'forecast_as_of_date': business_day.isoformat(), 'sandbox_replay': True})
        # The path identifies the module's context only. Supply all rows from the
        # in-memory snapshot, including when the live files have been replaced.
        with summary_scope(module.summary_path, self.censored_book(cutoff, hour_end)) as active:
            if not active.get('visible'):
                raise ValueError('回测快照缺少当前预测表')
            dashboard = module.build(None, Subject('backtest', '全部车型', 'group'))
        if dashboard is None:
            return None
        data = dashboard.views['week']['pages']['预测方案']['workspace']['data']
        data["score_weights"] = self.weight_settings["groups"]
        return data

    def small_hour(self, model, start, count):
        return self.elapsed_hour(model, start, count, '小订')

    def elapsed_hour(self, model, start, count, prefix):
        master = self.masters[model]
        points = (self.hourly.get((model, start), {}) if prefix == '小订'
                  else self.launch_hours.get((model, start, 'gross'), {}))
        origin = master.get(prefix + '开始小时')
        basis = '维护的开始小时'
        if origin is None or '首个正数' in str(master.get(prefix + '开始小时来源') or ''):
            origin = min((h for h, v in points.items() if type(h) is int and quantity(v) and v > 0), default=None)
            basis = '首笔正数所在小时'
        if type(origin) is not int or not 0 <= origin < 24:
            return None, basis, '缺少可定位的开始小时或首笔分时'
        last = origin + count - 1
        if last >= 24 or not all(quantity(points.get(h)) for h in range(origin, last + 1)):
            return None, basis, '同日分时窗口不完整'
        return last, basis, ''

    def terminal(self, model, metric):
        r = self.masters[model]
        prefix = '小订' if metric == 'small_orders' else '首销'
        start, end = as_date(r.get(prefix + '开始')), as_date(r.get(prefix + '结束'))
        if not start or not end or end < start or end >= self.as_of:
            return None
        # Published master totals may sum only the reported days. For scoring
        # require every day, and preserve an explicitly observed zero terminal.
        observations = self.terminal_days.get((model, metric), {})
        values = [observations.get(start + i * DAY) for i in range((end - start).days + 1)]
        if not all(quantity(v) for v in values):
            return None
        total = sum(values)
        return total if total == r.get(METRICS[metric]) else None

    def steady_actual(self, model, start, end):
        if start is None or end is None or start > end or end >= self.as_of:
            return None
        # Full published lock weeks and complete daily locks are both legitimate.
        # Never prorate a week to fill a partial opening week or holes in a week.
        total, cursor = 0, start
        while cursor <= end:
            sunday = min(end, cursor + timedelta(days=6 - cursor.weekday()))
            weekly = self.weekly.get(model, {}).get((cursor, sunday))
            if cursor.weekday() == 0 and sunday - cursor == 6 * DAY and quantity(weekly):
                total += weekly
            else:
                for offset in range((sunday - cursor).days + 1):
                    value = self.daily.get(model, {}).get(cursor + offset * DAY)
                    if not quantity(value):
                        return None
                    total += value
            cursor = sunday + DAY
        return total


def steady_periods(origin):
    monday = origin - origin.weekday() * DAY
    periods = [(max(origin, monday + 7 * n * DAY), monday + (7 * n + 6) * DAY) for n in range(4)]
    return dict(zip(('W1', 'W2', 'W3', 'W4', '4W'), [*periods, (origin, periods[-1][1])]))


def checkpoints(edition, days, stages, models, *, include_open=False):
    def case(model, stage, label, day, as_of, cutoff, **fields):
        return dict(model=model, stage=stage, label=label, day=day, asOf=as_of.isoformat(), cutoff=cutoff.isoformat(),
                    start=start.isoformat(), end=end.isoformat() if stage != 'steady' else '',
                    activity='|'.join((stage, model, start.isoformat())), **fields)

    steady_starts = defaultdict(list)
    for model, record in edition.masters.items():
        primary = record.get('primary_generation') or model
        steady_starts[primary].append(as_date(record.get('平销开始')))
        if models and model not in models:
            continue
        for stage, prefix in [('small', '小订'), ('launch', '首销')]:
            start, end = (as_date(record.get(prefix + key)) for key in ('开始', '结束'))
            if (stage not in stages or not start or not end or end < start or start >= edition.as_of
                    or (not include_open and end >= edition.as_of)):
                continue
            if stage == 'small' and has_reservation(record) is False:
                continue
            yield case(model, stage, '开订前' if stage == 'small' else '首销前',
                       0, start, start - DAY, preOpen=True)
            if stage == 'launch':
                for count in (1, 3, 6):
                    hour, basis, reason = edition.elapsed_hour(model, start, count, prefix)
                    if start == end and hour == 23:
                        reason = '已到收官时点'
                    yield case(model, stage, f'D1 +{count}h', 1, start, start, hours=count,
                               hourEnd=hour, hourBasis=basis, skip=reason)
            if stage == 'small':
                for count in (1, 3, 6):
                    hour, basis, reason = edition.small_hour(model, start, count)
                    yield case(model, stage, f'D1 +{count}h', 1, start, start, hours=count, hourEnd=hour, hourBasis=basis, skip=reason)
                points = edition.hourly.get((model, start), {})
                for hour in (9, 11, 17):
                    available = quantity(points.get(hour)) and any(quantity(v) and v > 0 for h, v in points.items() if type(h) is int and h <= hour)
                    yield case(model, stage, f'D1 {hour:02d}:59', 1, start, start, hourEnd=hour,
                               hourBasis='固定钟点', skip='' if available else '截至该钟点缺少有效订单分时')
            # At midnight after the terminal day the dashboard would simply return the actual.
            for dn in range(1, (min(end, edition.as_of) - start).days + 1):
                if days is None or dn in days:
                    cutoff = start + (dn - 1) * DAY
                    yield case(model, stage, f'D{dn} 收盘', dn, cutoff + DAY, cutoff)
    if 'steady' in stages:
        for model, starts in steady_starts.items():
            if (models and model not in models) or not all(starts):
                continue
            start = origin = max(starts)
            while origin < edition.as_of:
                yield case(model, 'steady', '起始日' if origin == start else '周一滚动', (origin - start).days + 1, origin, origin - DAY)
                origin += (7 - origin.weekday()) * DAY
