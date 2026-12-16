import sys
import unittest
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(HERE), str(HERE.parent / 'generate_html')]

from core.forecast_summary import (DAILY_SHEET, D12_SHEET, MASTER_SHEET,
                                   SMALL_HOURLY_SHEET, WEEKLY_SHEET, WorkbookView)
from replay import DAY, Edition, Sheet, checkpoints


class TimeInputsTests(unittest.TestCase):
    start = date(2026, 5, 10)

    def snapshot(self, future):
        start = self.start
        master = ('代际名', '二级代际名', '首销开始', '首销结束', '总大定', '直接大定占比',
                  '首销参考终值有效', '字段完整度', '小订开始', '小订结束', '总小订')
        e = object.__new__(Edition)
        e.book = WorkbookView([
            Sheet(MASTER_SHEET, master, [
                ('A', 'A1', start, start + 4*DAY, future, .4, True, .99, start - 10*DAY, start, 500),
                ('B', '', start - 10*DAY, start - DAY, 230, .2, True, 1., None, None, None),
                ('C', '', start + 4*DAY, start + 14*DAY, future, .8, True, 1., start, start+4*DAY, future),
            ]),
            Sheet(DAILY_SHEET, ('日期', '大定'), [(start, 10), (start+DAY, 0),
                  (start+2*DAY, 25), (start+3*DAY, future)]),
            Sheet(SMALL_HOURLY_SHEET, ('日期', '小时', '小时小订'), [
                (start, 11, 0), (start, 12, 5), (start+3*DAY, 9, future)]),
            Sheet(WEEKLY_SHEET, ('统计结束', '交车锁单'), [(start+4*DAY, future)]),
            Sheet(D12_SHEET, ('代际名', '二级代际名', 'D1小转大'),
                  [('A', 'A1', future), ('B', '', 25), ('C', '', future)]),
            Sheet('大定累计完成度', ('代际名', '二级代际名', 'D1'),
                  [('A', 'A1', 10/future), ('B', '', .5), ('C', '', .01)]),
        ])
        return e

    def test_presale_price_uses_observation_clock_including_release_hour(self):
        from core.model_identity import PRESALE_PRICE
        e = self.snapshot(120)
        master = e.book[MASTER_SHEET]
        master.header += (PRESALE_PRICE, '小订开始小时')
        master.rows = [r+(210000, 10) for r in master.rows]
        def price(d, hour=None):
            return e.censored_book(d, hour)[MASTER_SHEET].rows[2][-2]
        self.assertIsNone(price(self.start-DAY))
        self.assertIsNone(price(self.start, 9))
        self.assertEqual(price(self.start, 10), 210000)
        self.assertEqual(price(self.start), 210000)

    def test_d3_snapshot_independent_of_d4_and_later_totals(self):
        a, b = [self.snapshot(total).censored_book(self.start + 2*DAY) for total in (100, 900)]
        self.assertEqual([s.rows for s in a.worksheets], [s.rows for s in b.worksheets])
        self.assertEqual([row[1] for row in a[DAILY_SHEET].rows], [10, 0, 25])
        self.assertEqual(a[MASTER_SHEET].rows[0][4:8], (None, None, False, 0))
        self.assertEqual(a[MASTER_SHEET].rows[0][-1], 500)
        self.assertIsNone(a[MASTER_SHEET].rows[2][-1])
        self.assertEqual(a[D12_SHEET].rows, [('A', 'A1', None), ('B', '', 25), ('C', '', None)])
        self.assertEqual(a['大定累计完成度'].rows[1][-1], .5)

    def test_intraday_does_not_unlock_same_day_terminal(self):
        e = self.snapshot(100)
        before = e.censored_book(self.start, 11)
        self.assertEqual(before[DAILY_SHEET].rows, [])
        self.assertEqual(before[SMALL_HOURLY_SHEET].rows, [(self.start, 11, 0)])
        self.assertIsNone(before[MASTER_SHEET].rows[0][-1])
        self.assertEqual(e.censored_book(self.start)[MASTER_SHEET].rows[0][-1], 500)

    def test_open_activity_no_future_or_partial_day(self):
        e = self.snapshot(100)
        e.as_of = self.start + 3*DAY
        e.launch_hours = {}
        e.masters = {'A1': {'首销开始': self.start, '首销结束': self.start+6*DAY}}
        self.assertEqual(list(checkpoints(e, None, ['launch'], None)), [])
        cases = list(checkpoints(e, None, ['launch'], None, include_open=True))
        self.assertEqual([row['day'] for row in cases if row['label'].endswith('收盘')], [1, 2, 3])
        self.assertEqual({row['activity'] for row in cases}, {'launch|A1|2026-05-10'})
        self.assertEqual(cases[-1]['cutoff'], '2026-05-12')


if __name__ == '__main__':
    unittest.main()
