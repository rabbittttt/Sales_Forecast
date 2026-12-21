import copy
from datetime import date
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(HERE), str(HERE.parent / 'generate_html')]

from replay import DAY, Edition, steady_periods
from selection import enrich, summarize


START = date(2025, 1, 1)


def launch(index, actual=100, prediction=120, method='进度法'):
    day = START + index * 10 * DAY
    return dict(stage='launch', label='D1 收盘', metric='gross', model=str(index), activity=str(index),
                cutoff=day.isoformat(), settled=(day + 4 * DAY).isoformat(), day=1,
                method=method, prediction=prediction, actual=actual)


def history(count):
    return [row for i in range(count) for row in (launch(i), launch(i, 100, 98, '参数法'))]


def fixture():
    edition = object.__new__(Edition)
    edition.as_of = START + 200 * DAY
    edition.daily, edition.weekly, edition.hourly = {}, {}, {}
    edition.terminal_days, edition.masters = {}, {}
    for name, index in [('old', 0), ('now', 1), ('future', 2)]:
        day = START + index * 10 * DAY
        edition.masters[name] = {'小订开始': day, '小订结束': day + 2 * DAY, '总小订': 100,
                                 '小订开始小时': 8 + index, '首销开始': day, '首销结束': day + 2 * DAY,
                                 '总大定': 100}
        for metric in ('small_orders', 'gross'):
            edition.terminal_days[name, metric] = {day: 40, day + DAY: 10, day + 2 * DAY: 50}
        edition.hourly[name, day] = {8 + index: 12, 9 + index: 8, 10 + index: 16, 11 + index: 4}
    return edition


class SelectionTests(unittest.TestCase):
    def test_campaign_brand_uses_configuration_then_existing_name_lookup(self):
        e = fixture()
        name = '问界 A 2027款'
        e.masters[name] = {'品牌': ' 智界 ', '小订开始': START - DAY, '首销开始': START}
        base = dict(launch(0), model=name, cutoff='2024-12-31', preOpen=True, day=0)
        rows = [dict(base, stage='small', method='小订预测', metric='small_orders'), base,
                dict(base, method='参数法')]
        result = enrich(e, rows)
        self.assertEqual([r['brand'] for r in result], ['智界'] * 3)
        e.masters[name]['品牌'] = '待维护'
        self.assertEqual(enrich(e, [base])[0]['brand'], '问界')
        unknown, = enrich(e, [dict(base, model='unknown')])
        self.assertEqual(unknown['brand'], '')

    def test_steady_primary_brand_is_unambiguous(self):
        e = fixture()
        for model in ('a', 'b'):
            e.masters[model] = {'primary_generation': 'parent', '品牌': '享界', '平销开始': START - 2 * DAY}
        origin = START - 2 * DAY
        rows = [dict(stage='steady', method='滚动平销', model='parent', day=1,
                     label='起始日', cutoff=(origin-DAY).isoformat(), asOf=origin.isoformat(),
                     metric=metric, periodStart=start.isoformat(), periodEnd=end.isoformat())
                for metric, (start, end) in steady_periods(origin).items()]
        result = enrich(e, rows)
        self.assertEqual({r['brand'] for r in result}, {'享界'})
        e.masters['b']['品牌'] = '尚界'
        self.assertEqual(enrich(e, rows)[0]['brand'], '')

    def test_coverage_and_signed_error(self):
        rows = [launch(0, 100, 120), launch(1, 300, 270)]
        report, = summarize(rows)
        self.assertEqual((report['wape'], report['bias'], report['mae']), (12.5, -10, 25))
        self.assertEqual((report['n'], report['coverage'], report['worstError']), (2, 100, -30))
        rows += [launch(2, 100, None), launch(3, None)]
        report, = summarize(rows)
        self.assertAlmostEqual(report['coverage'], 200/3)
        self.assertEqual((report['noForecast'], report['missing'], report['wape']), (1, 1, 12.5))
        report, = summarize([launch(0, 0, 5), dict(launch(1, None), pending=True)])
        self.assertEqual((report['zero'], report['mae'], report['wape'], report['bias']), (1, 5, None, 5))
        self.assertEqual((report['pending'], report['missing']), (1, 0))

    def test_same_cohort_only_for_original_methods(self):
        rows = history(3)
        rows[-1]['prediction'] = None
        report = {r['method']: r for r in summarize(rows + [launch(1, method='典型进度')])}
        self.assertEqual(set(report), {'进度法', '参数法'})
        self.assertEqual({r['n'] for r in report.values()}, {2})
        self.assertEqual((report['进度法']['bias'], report['参数法']['bias']), (40, -4))
        self.assertEqual(report['参数法']['noForecast'], 1)

    def test_visible_prefix_only_and_no_generated_methods(self):
        edition = fixture()
        raw = [dict(launch(1), model='now', weights=[80, 20])]
        saved = copy.deepcopy(raw)
        before = enrich(edition, raw)
        self.assertEqual(raw, saved)
        self.assertEqual(len(before), 1)
        self.assertEqual(before[0]['observed'], 40)
        self.assertEqual(before[0]['weights'], [80, 20])
        for model in ('now', 'future'):
            edition.masters[model]['总大定'] += 1000
            edition.terminal_days[model, 'gross'][edition.masters[model]['首销结束']] += 1000
        self.assertEqual(before, enrich(edition, raw))
        del edition.terminal_days['now', 'gross'][START + 10 * DAY]
        self.assertIsNone(enrich(edition, raw)[0]['observed'])

    def test_clock_and_elapsed_hour_use_their_own_cutoffs(self):
        edition = fixture()
        base = dict(launch(1, method='小订预测'), model='now', stage='small', metric='small_orders')
        elapsed = dict(base, hourEnd=9, label='D1 +1h', hours=1)
        clock = dict(base, hourEnd=10, label='D1 10:59')
        rows = enrich(edition, [elapsed, clock, base])
        self.assertEqual([r['observed'] for r in rows], [12, 20, 40])
        del edition.hourly['now', START + 10 * DAY][10]
        self.assertIsNone(enrich(edition, [clock])[0]['observed'])

    def test_steady_keeps_distinct_origins_without_other_methods(self):
        e = fixture()
        monday = START + 5 * DAY
        e.masters['steady'] = {'平销开始': monday}
        e.weekly['steady'] = {(monday + i*7*DAY, monday + (i*7+6)*DAY): 70*i for i in range(5)}
        first, last = steady_periods(monday + 30 * DAY)['W1']
        row = dict(model='steady', stage='steady', label='周一滚动', cutoff=(first - DAY).isoformat(),
                   periodStart=first.isoformat(), periodEnd=last.isoformat(), day=31,
                   metric='W1', method='滚动平销', prediction=140, actual=150)
        second = dict(row, cutoff=(first+6*DAY).isoformat(),
                      periodStart=(first+7*DAY).isoformat(), periodEnd=(last+7*DAY).isoformat())
        rows = enrich(e, [row, second])
        self.assertEqual([r['method'] for r in rows], ['滚动平销'] * 2)
        report, = summarize(rows)
        self.assertEqual((report['n'], report['activities'], report['bias']), (2, 1, -20))


if __name__ == '__main__':
    unittest.main()
