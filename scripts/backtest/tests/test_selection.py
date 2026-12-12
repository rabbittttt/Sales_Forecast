import copy
from datetime import date
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(HERE), str(HERE.parent / 'generate_html')]

from replay import DAY, Edition, steady_periods
from selection import RULE, baselines, enrich, recommendations, summarize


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

    def test_same_cohort_and_separate_rule_comparison(self):
        rows = history(3)
        rows[-1]['prediction'] = None
        all_rows = rows + recommendations(rows, rows)
        report = {r['method']: r for r in summarize(all_rows)}
        self.assertEqual({r['n'] for r in report.values()}, {2})
        self.assertEqual(report[RULE]['pairedN'], 3)
        self.assertEqual(report[RULE]['pairedDelta'], 0)
        self.assertEqual(report['参数法']['pairedDelta'], -18)

    def test_earlier_holdout_and_data_visibility(self):
        now = [launch(9, None), launch(9, None, 98, '参数法')]
        past = history(6)
        later = history(14)[20:]
        first, = recommendations(past + later, now)
        self.assertEqual((first['support'], first['selected'], first['prediction']), (6, '参数法', 98))
        for r in later:
            r['actual'] = 999999
        self.assertEqual(recommendations(past + later, now), [first])
        # Same-day settlements cannot be used, even if the truth has since been filled.
        past[-2]['settled'] = past[-1]['settled'] = now[0]['cutoff']
        earlier, = recommendations(past, now)
        self.assertEqual((earlier['selected'], earlier['support']), ('进度法', 5))

    def test_no_repeat_activity_or_mixed_targets_and_unstable_holdout(self):
        current = [launch(9), launch(9, method='参数法')]
        for bad in ('activity', 'label', 'metric'):
            past = history(6)
            for row in past[-2:]:
                row[bad] = {'activity': '3', 'label': 'D2 收盘', 'metric': 'direct'}[bad]
            self.assertEqual(recommendations(past, current)[0]['selected'], '进度法')
        past = history(6)
        past[-1]['prediction'] = 300
        decision, = recommendations(past, current)
        self.assertEqual((decision['selected'], decision['decision']), ('进度法', '留出改善不稳定'))

    def test_typical_uses_earlier_settled_campaign_and_prefix_only(self):
        edition = fixture()
        raw = [dict(launch(1), model='now', weights=[80, 20])]
        saved = copy.deepcopy(raw)
        before = enrich(edition, raw)
        self.assertEqual(raw, saved)
        typical = next(r for r in before if r['method'] == '典型进度')
        self.assertEqual((typical['ratioModels'], typical['ratio'], typical['prediction']), (['old'], .4, 100))
        for model in ('now', 'future'):
            edition.masters[model]['总大定'] += 1000
            edition.terminal_days[model, 'gross'][edition.masters[model]['首销结束']] += 1000
        self.assertEqual(before, enrich(edition, raw))
        del edition.terminal_days['now', 'gross'][START + 10 * DAY]
        self.assertIsNone(baselines(edition, raw)[-1]['prediction'])

    def test_clock_and_elapsed_hour_do_not_share_completion_rates(self):
        edition = fixture()
        base = dict(launch(1, method='小订预测'), model='now', stage='small', metric='small_orders')
        elapsed = dict(base, hourEnd=9, label='D1 +1h', hours=1)
        clock = dict(base, hourEnd=9, label='D1 09:59')
        self.assertEqual(baselines(edition, [elapsed])[-1]['ratio'], .12)
        self.assertEqual(baselines(edition, [clock])[-1]['ratio'], .20)
        # No imputation from a complete daily total.
        del edition.hourly['old', START][9]
        self.assertIsNone(baselines(edition, [clock])[-1]['prediction'])
        self.assertEqual(baselines(edition, [base])[-1]['prediction'], 100)

    def test_steady_uses_only_whole_weeks_and_predicts_exact_day_count(self):
        e = fixture()
        monday = START + 5 * DAY
        e.masters['steady'] = {'平销开始': monday}
        e.weekly['steady'] = {(monday + i*7*DAY, monday + (i*7+6)*DAY): 70*i for i in range(5)}
        first, last = steady_periods(monday + 30 * DAY)['W1']
        row = dict(model='steady', stage='steady', label='周一滚动', cutoff=(first - DAY).isoformat(),
                   periodStart=first.isoformat(), periodEnd=last.isoformat(), day=31,
                   metric='W1', method='滚动平销', prediction=140, actual=150)
        _, nearest, trailing = baselines(e, [row])
        self.assertEqual((nearest['prediction'], trailing['prediction']), (150, 75))
        del e.weekly['steady'][monday, monday + 6*DAY]
        self.assertIsNone(baselines(e, [row])[-1]['prediction'])
        self.assertEqual(baselines(e, [row])[-2]['prediction'], 150)


if __name__ == '__main__':
    unittest.main()
