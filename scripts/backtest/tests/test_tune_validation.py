"""Walk-forward checks must work with dated series, not a random split."""
import copy
from datetime import date, timedelta
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tune_validation import suggest, summarize


AS_OF = '2026-12-01'


def row(i, **values):
    day = date(2026, 1, 1) + timedelta(days=i*10)
    return dict(dict(activity=str(i), stage='launch', metric='gross', method='进度法',
                     label='D1 收盘', cutoff=day.isoformat(), settled=(day+timedelta(days=5)).isoformat(),
                     actual=100, prediction=120, variants={'60/40': 105, '前三': 110}, segments=[]),
                **values)


class ParameterValidationTests(unittest.TestCase):
    def test_strict_cutoff_and_separate_targets(self):
        rows = [row(i) for i in range(6)]
        now = row(8, actual=None)
        expected = suggest(rows, now)
        self.assertEqual((expected['recommended'], expected['n']), ('60/40', 6))
        rows += [row(7, settled=now['cutoff']), row(9), row(6, activity='8'),
                 row(7, settled=None), row(7, pending=True), row(7, label='D2 收盘'),
                 row(7, method='参数法'), row(7, metric='direct'), row(7, stage='small')]
        for r in rows[6:]:
            r.update(actual=999999, variants={'不同参数': 999999})
        saved = copy.deepcopy(rows)
        self.assertEqual(suggest(rows, dict(now, actual=0)), expected)
        self.assertEqual(suggest(reversed(rows), now), expected)
        self.assertEqual(rows, saved)
        self.assertEqual(summarize([row(7, settled=AS_OF), row(7, settled='')], AS_OF), [])

    def test_forward_replay_does_not_apply_final_winner_to_earlier_cases(self):
        result, = summarize([row(i) for i in range(8)], AS_OF)
        self.assertEqual((result['n'], result['trainN'], result['holdoutN']), (8, 5, 3))
        self.assertEqual((result['baseWape'], result['wape'], result['delta']), (20, 5, -15))
        self.assertEqual((result['wins'], result['losses'], result['bias']), (3, 0, 15))
        self.assertEqual((result['forwardN'], result['forwardSwitches']), (8, 2))
        self.assertEqual((result['forwardBaseWape'], result['forwardWape']), (20, 16.25))
        self.assertEqual((result['forwardBaseBias'], result['forwardBias']), (160, 130))

    def test_no_second_attempt_or_cherry_picking_on_validation(self):
        rows = [row(i) for i in range(6)]
        rows[-1]['variants'] = {'60/40': 250, '前三': 100}
        first = suggest(rows, row(9))
        self.assertEqual((first['candidate'], first['recommended']), ('60/40', ''))
        rows[-1]['variants']['60/40'] = None
        second = suggest(rows, row(9))
        self.assertEqual((second['candidate'], second['recommended']), ('60/40', ''))
        self.assertEqual((second['holdoutN'], second['holdoutPaired']), (3, 2))
        rows[-1]['variants']['60/40'] = 100
        current = suggest(rows, row(9, variants={'前三': 100}))
        self.assertEqual((current['candidate'], current['recommended']), ('60/40', ''))
        self.assertEqual(suggest(rows, row(9, prediction=None))['recommended'], '')

    def test_isolated_holdout_and_tied_settlements(self):
        rows = [row(i) for i in range(6)]
        rows[2]['settled'] = rows[3]['cutoff']
        self.assertEqual(suggest(rows, row(8))['reason'], '独立留出不足')
        rows[2]['settled'] = rows[3]['settled']
        self.assertEqual(suggest(rows, row(8))['holdoutN'], 4)
        self.assertEqual(suggest(rows, row(8))['recommended'], '')

    def test_partial_candidates_described_without_leaking_into_selection(self):
        rows = [row(i, variants={'前三': 120, '60/40': 105}) for i in range(6)]
        rows[0]['variants']['60/40'] = None
        for r in rows[3:]:
            r['variants']['留出期才有'] = 100
        out, = summarize(rows, AS_OF)
        self.assertEqual((out['candidate'], out['recommended']), ('前三', ''))
        items = {v['candidate']: v for v in out['comparisons']}
        partial = items['60/40']
        self.assertEqual((partial['changedN'], partial['trainChangedN'], partial['holdoutChangedN']), (5, 2, 3))
        self.assertEqual((partial['trainN'], partial['trainPaired'], partial['trainWins']), (3, 2, 2))
        self.assertAlmostEqual(partial['trainCoverage'], 200/3)
        self.assertEqual((partial['holdoutCoverage'], partial['holdoutBaseWape'], partial['holdoutWape']),
                         (100, 20, 5))
        self.assertEqual(items['前三']['changedN'], 0)
        self.assertEqual(items['留出期才有']['trainPaired'], 0)
        self.assertIsNone(items['留出期才有']['trainWape'])
        self.assertNotIn('comparisons', suggest(rows, row(7)))

    def test_steady_multiple_weeks_are_independent_by_activity(self):
        weeks = [row(i, stage='steady', activity=str(i//2), metric='W1',
                     variants={'60/40': 105 if i % 2 else 999}) for i in range(12)]
        weeks += [dict(weeks[-1]), dict(weeks[-1], cutoff='2026-07-01',
                                      settled='2026-07-08', prediction=None)]
        result, = summarize(weeks, AS_OF)
        self.assertEqual((result['n'], result['forwardN'], result['recommended']), (6, 6, '60/40'))
        self.assertEqual(summarize(weeks[:10], AS_OF)[0]['recommended'], '')

    def test_non_coverage_zero_truth_and_unresolved_periods(self):
        rows = [row(0, actual=100, prediction=120), row(1, actual=300, prediction=270),
                row(2, actual=0, prediction=0), row(3, actual=None), row(4, prediction=None),
                row(5, pending=True), row(6, settled=None)]
        out, = summarize(rows, AS_OF)
        self.assertEqual((out['total'], out['zero'], out['missing'], out['noForecast']), (5, 1, 1, 1))
        self.assertEqual((out['n'], out['coverage'], out['forwardBaseWape'], out['forwardBias']),
                         (3, 75, 12.5, -10))
        zeros = [row(i, actual=0) for i in range(6)]
        result, = summarize(zeros, AS_OF)
        self.assertEqual((result['recommended'], result['forwardWape']), ('', None))
        self.assertEqual(suggest([row(i) for i in range(3)]+zeros[3:], row(7))['reason'], '留出实绩总量为零')

    def test_minimum_gain_and_majority_are_both_required(self):
        for scenario, expected in [([118]*3, '60/40'), ([119]*3, ''), ([100, 120, 120], '')]:
            for fold in (0, 3):
                rows = [row(i, variants={'60/40': 100}) for i in range(6)]
                for i, value in enumerate(scenario):
                    rows[i+fold]['variants']['60/40'] = value
                self.assertEqual(suggest(rows, row(7))['recommended'], expected)

    def test_prespecified_segment_priority_no_search_after_failed_holdout(self):
        rows = [row(i, segments=['有盲订'] if i < 6 else ['年度换代']) for i in range(12)]
        rows[5]['variants']['60/40'] = 250
        first = suggest(rows, row(12, segments=['有盲订', '年度换代']))
        self.assertEqual((first['segment'], first['recommended']), ('有盲订', ''))
        second = suggest(rows, row(12, segments=['无样本', '年度换代']))
        self.assertEqual((second['segment'], second['recommended']), ('年度换代', '60/40'))
        general = suggest(rows, row(12, segments=['无样本']))
        self.assertEqual(general['segment'], '全部活动')
        self.assertIn('细分样本不足', general['reason'])
        result = {r['segment']: r['n'] for r in summarize(rows, AS_OF)}
        self.assertEqual(result, {'全部活动': 12, '有盲订': 6, '年度换代': 6})


if __name__ == '__main__':
    unittest.main()
