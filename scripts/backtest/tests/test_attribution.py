import sys
import unittest
from copy import deepcopy
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(HERE), str(HERE.parent / 'generate_html')]

from attribution import annotate, reconcile


def launch(method='进度法', *, actual=(10000, 6000, 4000), predicted=(12000, 7500, 4400)):
    return [dict(id=method + metric, model='A', stage='launch', activity='launch|A|2026-01-01',
                 label='D3 收盘', cutoff='2026-01-03', settled='2026-01-20', method=method,
                 batch='b', parameterVersion='v', source='现有汇总回算', metric=metric,
                 observedParts=dict(small_to_big=3000, direct=2200),
                 progress=dict(small_to_big=.4, direct=.5), smallTotal=10000,
                 conversion=.6, direct_share=.5, actual=target, prediction=estimate)
            for metric, target, estimate in zip(('gross', 'small_to_big', 'direct'), actual, predicted)]


class AttributionTests(unittest.TestCase):
    def test_replacement_contributions_and_unreconciled_remainder(self):
        expected = reconcile(12000, 10000, [('第一步', 10500), ('第二步', 10100)])
        self.assertEqual([s['contribution'] for s in expected['steps']], [1500, 400])
        self.assertEqual(expected['unexplained'], 100)
        gross, small, direct = annotate(launch())
        self.assertEqual([s['after'] for s in gross['steps']], [10500, 10100])
        self.assertEqual([s['before'] for s in gross['steps']], [12000, 10500])
        self.assertEqual(gross['unexplained'], 100)
        self.assertEqual([s['contribution'] for s in small['steps']], [1500])
        self.assertEqual([s['contribution'] for s in direct['steps']], [400])
        for row in [gross, small, direct]:
            explained = sum(s['contribution'] for s in row['steps'])
            self.assertEqual(explained + row['unexplained'], row['prediction'] - row['actual'])

    def test_conversion_also_affects_direct_then_share_changes_direct_only(self):
        rows = launch('参数法', actual=(10000, 5200, 4800), predicted=(12000, 6000, 6000))
        gross, small, direct = annotate(rows)
        self.assertEqual([s['contribution'] for s in gross['steps']], [1600, 400])
        self.assertEqual([s['contribution'] for s in small['steps']], [800])
        self.assertEqual([s['contribution'] for s in direct['steps']], [800, 400])
        self.assertTrue(all(row['unexplained'] == 0 for row in rows))
        # An independently enforced actual-count floor remains active in both steps.
        rows = launch('参数法', actual=(10000, 4000, 6000), predicted=(12000, 6000, 6000))
        for row in rows:
            row['observedParts']['direct'] = 5500
        self.assertEqual([s['contribution'] for s in annotate(rows)[0]['steps']], [2500, -500])

    def test_zero_final_and_missing_parameters_do_not_invent_factors(self):
        zero = launch(actual=(0, 0, 0))
        for row in zero:
            row['observedParts'] = dict(small_to_big=0, direct=0)
        self.assertEqual(annotate(zero)[0]['unexplained'], 12000)
        unknown = launch('参数法')
        unknown[0].pop('direct_share')
        unknown[0]['gross_plus_5pp'] = 13000
        unknown[0]['gross_minus_5pp'] = 11000
        self.assertEqual(annotate(unknown)[0]['steps'], [])
        self.assertEqual(unknown[0]['unexplained'], 2000)
        for field in ('prediction', 'actual'):
            unknown[0][field] = None
            self.assertIsNone(annotate(unknown)[0]['unexplained'])
        missing = launch()
        missing[0]['pending'] = True
        self.assertIsNone(annotate(missing)[0]['unexplained'])

    def test_method_version_batch_time_and_source_must_match(self):
        for field in ['activity', 'method', 'batch', 'parameterVersion', 'params', 'source', 'cutoff', 'label']:
            with self.subTest(field=field):
                rows = launch()
                for row in rows[1:]:
                    row[field] = 'other'
                gross = annotate(rows)[0]
                self.assertEqual(gross['steps'], [])
                self.assertEqual(gross['unexplained'], 2000)

    def test_intraday_estimates_use_formula_inputs_and_keep_observations(self):
        rows = launch()
        for row in rows:
            row.update(intradayEstimate=True, anchorParts=row['observedParts'],
                       observedParts=dict(small_to_big=0, direct=0))
        gross = annotate(rows)[0]
        self.assertEqual([s['contribution'] for s in gross['steps']], [1500, 400])
        self.assertTrue(all('盘中估算' in s['name'] for s in gross['steps']))
        self.assertEqual(gross['observedParts']['direct'], 0)

    def test_overlapping_reservations_need_an_independently_verified_terminal(self):
        rows = launch('参数法', predicted=(4800, 2400, 2400))
        for row in rows:
            row.update(smallEstimated=True, smallTotal=4000, observedParts=dict(small_to_big=0, direct=0))
        self.assertEqual(annotate(rows)[0]['steps'], [])
        for row in rows:
            row['settledSmallTotal'] = 12000
        gross = annotate(rows)[0]
        self.assertEqual([s['after'] for s in gross['steps']], [14400, 12000, 10000])
        self.assertEqual(gross['unexplained'], 0)
        self.assertEqual(gross['smallTotal'], 4000)

    def test_similar_uses_only_prior_settled_distinct_activities_and_prefers_archive(self):
        base = launch()[0]

        def previous(name, forecast, **changes):
            return {**base, 'id': name, 'activity': name, 'model': name, 'prediction': forecast,
                    'cutoff': '2025-12-01', 'settled': '2025-12-30', **changes}

        rows = [
            base, previous('高', 12500), previous('低', 8500), previous('正常', 10050),
            previous('留档', 11800, source='当日留档', activity='高'),
            previous('当天', 12000, settled=base['cutoff']),
            previous('将来', 12000, settled='2026-01-04'),
            previous('同活动', 12000, activity=base['activity']),
            previous('另一日', 12000, label='D2 收盘'),
            previous('另一方法', 12000, method='参数法'),
            previous('待结算', 12000, pending=True),
            previous('异常', 12000, mismatch=True),
        ]
        annotate(rows)
        self.assertEqual(base['similar'], ['留档', '低', '正常'])
        # Repeat processing does not duplicate steps or comparisons.
        saved = deepcopy(rows)
        self.assertEqual(annotate(rows), saved)
        base['actual'] = 20000
        self.assertEqual(annotate(rows)[0]['similar'], ['留档', '低', '正常'])


if __name__ == '__main__':
    unittest.main()
