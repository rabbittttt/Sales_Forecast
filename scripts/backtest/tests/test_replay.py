import sys
import unittest
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(HERE), str(HERE.parent / 'generate_html')]

from core.forecast_summary import DAILY_SHEET, GUIDE_SHEET, MASTER_SHEET, SMALL_HOURLY_SHEET, WEEKLY_SHEET, WorkbookView
from replay import DAY, Edition, Sheet, checkpoints, steady_periods
from report import metrics
from run import score


class ReplayTests(unittest.TestCase):
    def test_parallel_stage_label_does_not_reuse_launch_locks_as_flat_sales(self):
        day = date(2025, 8, 25)
        edition = Edition(WorkbookView([
            Sheet(GUIDE_SHEET, ('项目', '内容'), [('数据判定日期', day)]),
            Sheet(DAILY_SHEET, ('代际名', '二级代际名', '日期', '订单阶段', '大定', '交车锁单'), [
                ('M8', None, day - DAY, '小订/平销', 40, 15),
                ('M8', None, day, '小订/首销/平销', 100, 70),
                ('M8', None, day + DAY, '首销/平销', 80, 50)]),
        ]))
        self.assertEqual(edition.daily['M8'], {day - DAY: 15})
        self.assertEqual(edition.terminal_days['M8', 'gross'], {day: 100, day + DAY: 80})

    def test_intraday_censors_day_total_future_hours_weeks_and_inferred_launch_time(self):
        day = date(2025, 3, 10)
        master = ('小订开始','小订开始小时','小订开始小时来源','小订发布时段',
                  '首销开始','首销开始小时','首销开始小时来源','首销发布时段')
        edition = object.__new__(Edition)
        edition.book = WorkbookView([
            Sheet(MASTER_SHEET, master, [(day, 7, 'D1首个正数订单小时', '上午', day + DAY, 15, 'D1首个正数订单小时', '下午')]),
            Sheet(DAILY_SHEET, ('日期',), [(day - DAY,), (day,), (day + DAY,)]),
            Sheet(SMALL_HOURLY_SHEET, ('日期','小时'), [(day, 7), (day, 8), (day, 11), (day + DAY, 0)]),
            Sheet(WEEKLY_SHEET, ('统计结束',), [(day - DAY,), (day,)]),
        ])
        view = edition.censored_book(day, 8)
        self.assertEqual(view[DAILY_SHEET].rows, [(day - DAY,)])
        self.assertEqual(view[SMALL_HOURLY_SHEET].rows, [(day, 7), (day, 8)])
        self.assertEqual(view[WEEKLY_SHEET].rows, [(day - DAY,)])
        self.assertEqual(view[MASTER_SHEET].rows[0][1], 7)
        self.assertIsNone(view[MASTER_SHEET].rows[0][5])
        self.assertIsNone(edition.censored_book(day, 6)[MASTER_SHEET].rows[0][1])
        close = edition.censored_book(day, None)
        self.assertEqual(close[DAILY_SHEET].rows, [(day - DAY,), (day,)])
        self.assertNotIn((day + DAY, 0), close[SMALL_HOURLY_SHEET].rows)

    def test_partial_sums_cannot_be_truth_and_true_zero_counts(self):
        day = date(2025, 1, 1)
        e = object.__new__(Edition)
        e.masters = {'A': {'小订开始':day, '小订结束':day + DAY, '总小订':0}}
        e.terminal_days = {('A','small_orders'): {day:0}}
        e.as_of = day + 2 * DAY
        self.assertIsNone(e.terminal('A','small_orders'))
        e.terminal_days['A','small_orders'][day + DAY] = 0
        self.assertEqual(e.terminal('A','small_orders'), 0)
        e.masters['A']['总小订'] = 1
        self.assertIsNone(e.terminal('A','small_orders'))

    def test_opening_week_and_disjoint_weeks_use_only_verified_truth(self):
        e = object.__new__(Edition)
        start = date(2025, 1, 1)  # Wednesday
        e.as_of = start + 40 * DAY
        e.daily = {'A': {start + i * DAY: 1 for i in range(5)}}
        e.weekly = {'A': {(start + (5 + 7*i) * DAY, start + (11 + 7*i) * DAY): 70 for i in range(3)}}
        periods = steady_periods(start)
        self.assertEqual(e.steady_actual('A', *periods['W1']), 5)
        self.assertEqual(e.steady_actual('A', *periods['4W']), 215)
        del e.daily['A'][start + DAY]
        self.assertIsNone(e.steady_actual('A', *periods['4W']))
        self.assertEqual(e.steady_actual('A', *periods['W3']), 70)

    def test_hour_buckets_require_contiguous_samples_and_no_terminal_day_forecast(self):
        start = date(2025, 1, 2)
        e = object.__new__(Edition)
        e.masters = {'A': {'小订开始': start, '小订结束':start + 2 * DAY, '有小订':True}}
        e.hourly = {('A',start): {4: 6, 6: 3}}
        e.as_of = start + 5 * DAY
        self.assertEqual(e.small_hour('A', start, 1), (4,'首笔正数所在小时',''))
        self.assertIsNone(e.small_hour('A', start, 3)[0])
        cases = list(checkpoints(e, None, {'small'}, None))
        self.assertEqual([c['day'] for c in cases if c['label'].endswith('收盘')], [1,2])

    def test_full_cycle_keeps_days_after_week_one_and_excludes_today_and_terminal(self):
        start = date(2025, 12, 1)
        e = object.__new__(Edition)
        e.as_of = start + 50 * DAY
        e.masters = {'A': {'小订开始': start, '小订结束': start + 44 * DAY, '有小订': True,
                           '首销开始': start, '首销结束': start + 69 * DAY}}
        e.hourly = {}
        e.launch_hours = {}
        cases = list(checkpoints(e, None, {'small', 'launch'}, None, include_open=True))
        small = [r for r in cases if r['stage'] == 'small' and r['label'].endswith('收盘')]
        launch = [r for r in cases if r['stage'] == 'launch' and r['label'].endswith('收盘')]
        self.assertEqual([r['day'] for r in small], list(range(1, 45)))
        self.assertEqual([r['day'] for r in launch], list(range(1, 51)))
        self.assertEqual(small[-1]['cutoff'], '2026-01-13')
        self.assertEqual(launch[-1]['asOf'], e.as_of.isoformat())

    def test_pre_open_and_launch_hour_inputs_and_components(self):
        from run import expected
        from selection import enrich
        start = date(2026, 1, 6)
        e = object.__new__(Edition)
        e.masters = {'A': {'首销开始': start, '首销结束': start + DAY, '首销开始小时': 9,
                            '小订开始': start - 2*DAY, '小订结束': start, '有小订': True}}
        e.terminal_days, e.hourly = {}, {}
        e.launch_hours = {('A', start, 'gross'): {9: 0, 10: 1, 11: 3, 13: 5, 14: 80},
                          ('A', start, 'direct'): {9: 0, 10: 1}}
        e.as_of = start + 2*DAY
        points = list(checkpoints(e, None, ['small','launch'], None))
        before = [c for c in points if c.get('preOpen')]
        self.assertEqual([c['label'] for c in before], ['开订前', '首销前'])
        self.assertEqual(before[1]['cutoff'], '2026-01-05')
        self.assertEqual(set(method for method, metric in expected(before[1], e)), {'参数法'})
        self.assertIsNone(enrich(e, [dict(before[1], method='参数法', metric='gross')])[0]['observed'])
        times = [c for c in points if c['stage']=='launch' and c.get('hours')]
        self.assertEqual([c['hourEnd'] for c in times], [9, 11, None])
        self.assertTrue(times[2]['skip'])
        def obs(c, metric):
            return enrich(e, [dict(c, method='进度法', metric=metric)])[0]['observed']
        self.assertEqual(obs(times[0], 'gross'), 0)
        self.assertEqual(obs(times[1], 'gross'), 4)
        self.assertIsNone(obs(times[1], 'direct'))
        e.launch_hours['A', start, 'gross'][13] = 700
        self.assertEqual(obs(times[1], 'gross'), 4)

    def test_missing_zero_and_signed_bias(self):
        case = {'model': 'A'}
        def one(actual, estimate):
            return next(score(case, {('x', 'm'): (actual,'','')}, [{'method':'x','metric':'m','prediction':estimate}]))
        valid = one(0, 2)
        self.assertEqual(metrics([valid])[-3:], [2, None, None])
        self.assertEqual(metrics([valid, one(10, 7), one(None, 0), one(5, None)]), [4,1,2,1,1,2.5,50,-10])


if __name__ == '__main__':
    unittest.main()
