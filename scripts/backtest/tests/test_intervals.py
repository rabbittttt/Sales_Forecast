"""Isolated replay examples; no fixture is loaded by a generated forecast."""
import json
from datetime import date, timedelta
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(HERE), str(HERE.parent / 'generate_html')]

from intervals import annotate, coverage, timing


def day(offset):
    return (date(2025, 1, 1) + timedelta(days=offset)).isoformat()


def case(index, dn=1, prediction=100, actual=100, **changes):
    start = index * 20
    row = dict(model=f'M{index}', activity=f'A{index}', stage='small', method='小订预测',
               metric='small_orders', day=dn, label=f'D{dn} 收盘', cutoff=day(start + dn - 1),
               settled=day(start + 12), actual=actual, prediction=prediction)
    return {**row, **changes}


class IntervalTests(unittest.TestCase):
    def test_unverified_a_never_enters_calibration(self):
        rows = annotate([case(i) for i in range(10)] + [case(10, mismatch=True), case(11)])
        self.assertIsNone(rows[-2]['lower'])
        self.assertEqual(rows[-1]['historyN'], 10)

    def test_real_holdout_coverage_is_80_percent_including_boundaries(self):
        # Ten earlier relative residuals 1%, ... 10%; ceil(0.8 * 11) = 9.
        training = [case(i, actual=101+i) for i in range(10)]
        holdout = [case(i+10, cutoff=day(200), settled=day(215), actual=v)
                   for i, v in enumerate((90, 91, 93, 94, 96, 97, 98, 100, 109, 110))]
        pending = case(30, cutoff=day(200), actual=None)
        rows = annotate([pending, *reversed(holdout), *training])
        self.assertTrue(all(r['lower'] is None for r in training))
        self.assertTrue(all((r['lower'], r['upper'], r['width']) == (91, 109, 18) for r in holdout))
        self.assertIsNone(pending['hit'])
        self.assertEqual(coverage(rows), 80)
        point, = timing(rows)['points']
        self.assertEqual((point['n'], point['intervalN'], point['coverage']), (20, 10, 80))
        self.assertEqual(point['width'], 18)
        json.dumps([rows, timing(rows)], allow_nan=False)

    def test_invalid_interval_or_actual_has_no_coverage(self):
        bad = [dict(lower=hi, upper=lo, actual=a)
               for hi, lo, a in [(9, 5, 7), (None, 10, 8), (5, 10, None), (0, 10, float('nan'))]]
        self.assertIsNone(coverage(bad))
        self.assertEqual(coverage([*bad, dict(lower=0, upper=0, actual=0)]), 100)

    def test_sparse_history_dates_and_other_activity_cutoff(self):
        current = case(10)
        sparse = [case(i, actual=90) for i in range(9)]
        unknown = [case(9, actual=None), case(9, prediction=None), case(9, settled=current['cutoff']),
                   case(9, method='择优规则'), case(9, stage='launch'), case(9, metric='gross'),
                   case(9, activity=current['activity']), case(9, 2), case(9, settled=None)]
        annotate([*sparse, *unknown, current])
        self.assertEqual((current['historyN'], current['historyMAE']), (9, 10))
        self.assertAlmostEqual(current['historyWAPE'], 100/9)
        self.assertIn('至少需 10', current['intervalReason'])
        self.assertIsNone(current['width'])
        self.assertIsNone(current['hit'])
        self.assertIsNone(timing([current])['points'][0]['coverage'])

    def test_future_outcomes_and_repeated_activity_do_not_change_bounds(self):
        past = [case(i, actual=80) for i in range(10)]
        duplicate = case(8, actual=80)
        current = case(10, prediction=500)
        future = case(11)
        rows = [current, duplicate, *past, future]
        annotate(rows)
        self.assertEqual(current['historyN'], 10)
        self.assertEqual((current['lower'], current['upper']), (400, 600))
        future.update(actual=10000)
        current.update(actual=None)
        annotate(rows[::-1])
        self.assertEqual((current['lower'], current['upper']), (400, 600))
        self.assertIsNone(current['hit'])

    def test_filtered_query_can_use_history_without_modifying_it(self):
        past = [case(i, actual=80) for i in range(10)] + [case(10, pending=True)]
        current = case(12, prediction=0, pending=True, hourEnd=None)
        rows = annotate([current], history=iter(past))
        self.assertEqual(rows, [current])
        self.assertFalse(any('historyN' in r for r in past))
        self.assertEqual((current['historyN'], current['lower'], current['upper']), (10, 0, 1))
        self.assertIsNone(current['hit'])
        self.assertEqual(timing(rows)['points'][0]['n'], 0)

    def test_zero_is_an_observation_and_missing_prediction_stays_missing(self):
        rows = [case(i, prediction=0, actual=0) for i in range(11)]
        missed = case(11, prediction=None, reason='没有可用参考')
        annotate([*rows, missed])
        zero = rows[-1]
        self.assertEqual((zero['lower'], zero['upper'], zero['width'], zero['hit']), (0, 0, 0, True))
        self.assertEqual(zero['historyMAE'], 0)
        self.assertIsNone(zero['historyWAPE'])
        self.assertEqual(missed['intervalReason'], '没有可用参考')
        self.assertIsNone(missed['width'])


class TimingTests(unittest.TestCase):
    def test_pair_uses_only_shared_real_targets_and_shared_bounds(self):
        shared = [case(1, 1, 130), case(1, 2, 95), case(2, 1, 90), case(2, 2, 60)]
        for row in shared[:3]:
            row.update(lower=90, upper=110, width=20)
        extra = [case(3, 1, 700), case(4, 2, 400), case(3, 2, None), case(4, 1, actual=None)]
        result = timing(extra + shared)
        pair, = result['comparisons']
        self.assertEqual((pair['n'], pair['mae'], pair['nextMAE']), (2, 20, 22.5))
        self.assertEqual((pair['wape'], pair['nextWAPE']), (20, 22.5))
        self.assertEqual((pair['intervalN'], pair['width'], pair['nextWidth']), (1, 20, 20))
        self.assertEqual((pair['improvement'], pair['revision']), (-2.5, 32.5))
        self.assertEqual([(r['activity'], r['improvement']) for r in result['cases']], [('A2', -30), ('A1', 25)])
        self.assertIsNone(result['decisions'][0]['best'])

    def test_clock_and_hour_after_opening_are_not_pooled_with_closes(self):
        rows = [
            case(0, hours=1, label='D1 +1h', hourEnd=9),
            case(0, hours=3, label='D1 +3h', hourEnd=11),
            case(0, label='D1 09:59', hourEnd=9),
            case(1, label='D1 11:59', hourEnd=11),
            case(2, hours=1, label='D1 +1h', hourEnd=None, skip='缺分时'),
            case(0), case(0, 2), case(1), case(1, 2),
        ]
        results = timing(annotate(rows[::-1]))
        pairs = {(r['label'], r['nextLabel']): r['n'] for r in results['comparisons']}
        self.assertEqual(pairs, {('D1 +1h', 'D1 +3h'): 1, ('D1 09:59', 'D1 11:59'): 0,
                                 ('D1 收盘', 'D2 收盘'): 2})

    def test_one_activity_one_week_and_one_rolling_lead_per_comparison(self):
        def week(index, target, lead, forecast):
            return case(index, stage='steady', label='周一滚动', method='滚动平销', prediction=forecast,
                        cutoff=day(target - 1 - (lead - 1)*7), metric=f'W{lead}',
                        periodStart=day(target), periodEnd=day(target+6), settled=day(target+6))
        rows = [week(0, 42, 2, 150), week(0, 42, 1, 100), week(0, 49, 2, 110), week(0, 49, 1, 120),
                week(1, 56, 2, 130), week(1, 63, 1, 110), dict(week(0, 49, 1, 100), metric='4W')]
        result = timing(annotate(rows))
        pair, = result['comparisons']
        self.assertEqual((pair['metric'], pair['label'], pair['nextLabel']), ('W', 'W2', 'W1'))
        self.assertEqual((pair['n'], pair['improvement']), (1, -10))
        self.assertEqual(rows[4]['historyN'], 0)  # First W2 settled on the cutoff, not before it.
        self.assertEqual(rows[5]['historyN'], 1)  # Two W1 results from one activity count once.
        self.assertEqual(result['cases'][0]['periodStart'], day(49))

    def test_first_reliable_and_lowest_wape_are_separate(self):
        rows = [case(i, dn, p) for i in range(20) for dn, p in [(3, 105), (1, 130), (2, 110)]]
        rows.append(case(1, 4, 100))  # no support for a D4 recommendation
        decision, = timing(annotate(rows))['decisions']
        self.assertEqual((decision['n'], decision['intervalN']), (20, 10))
        self.assertEqual((decision['first'], decision['best']), ('D2 收盘', 'D3 收盘'))
        self.assertEqual((decision['firstWAPE'], decision['bestWAPE']), (10, 5))

    def test_no_stable_winner_with_single_influential_case(self):
        rows = [case(i, dn, p) for i in range(6) for dn, p in [(1, 101), (2, 110 if i else 100)]]
        rows[0]['prediction'] = 190
        decision, = timing(annotate(rows))['decisions']
        self.assertEqual(decision['lowest'], ['D2 收盘'])
        self.assertIsNone(decision['best'])
        self.assertIsNone(decision['first'])
        self.assertIn('随单个活动变化', decision['reason'])


if __name__ == '__main__':
    unittest.main()
