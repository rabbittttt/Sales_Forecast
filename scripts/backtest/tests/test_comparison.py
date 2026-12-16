import base64
from datetime import date
import gzip
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch, Mock

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'backtest'), str(ROOT / 'generate_html')]

import lab_inputs
import selection
import study


class ComparisonTests(TestCase):
    def test_real_calendar_origin_is_relative_to_each_activity(self):
        self.assertEqual(selection.relative_week(date(2025, 12, 31), date(2026, 1, 5)), 2)
        self.assertEqual(selection.relative_week(date(2025, 12, 29), date(2026, 1, 5)), 2)
        self.assertEqual(selection.relative_week(date(2026, 1, 4), date(2026, 1, 4)), 1)
        self.assertEqual(selection.relative_week(date(2026, 1, 5), date(2026, 1, 5)), 1)

    def test_input_interning_keeps_masks_and_does_not_read_future_truth(self):
        store = tempfile.TemporaryDirectory()
        self.addCleanup(store.cleanup)
        self.enterContext(patch.object(study, 'STORE', Path(store.name)))
        engine = self.enterContext(patch.object(study, 'engine_version', return_value='first'))
        observations = [2, 0, 6, 900]
        def snapshot(_, day, hour):
            return {'actuals': [{'days': observations[:day.day]}], 'hour': hour,
                    'history': [{'model': 'A'}, {'model': 'B'}]}
        edition = SimpleNamespace(signature='one', payload=Mock(side_effect=snapshot))
        rows = [dict(cutoff='2026-04-03', hourEnd=h) for h in (None, 0, 5, 5)]
        first = lab_inputs.build(edition, None, rows)
        self.assertEqual(edition.payload.call_count, 3)
        self.assertIn('2026-04-03@0', first['points'])
        indices = first['points']['2026-04-03']
        def decode(i):
            return json.loads(gzip.decompress(base64.b64decode(first['pool'][i])))
        self.assertEqual(decode(indices['actuals'][0]), {'days': [2, 0, 6]})
        self.assertEqual([decode(i)['model'] for i in indices['history']], ['A', 'B'])
        self.assertEqual(lab_inputs.build(edition, None, rows), first)
        self.assertEqual(edition.payload.call_count, 3)
        observations[3] = 1800
        edition.signature = 'two'
        second = lab_inputs.build(edition, None, rows)
        self.assertNotEqual(second['key'], first['key'])
        self.assertEqual(second['pool'], first['pool'])
        engine.return_value = 'second'
        self.assertNotEqual(lab_inputs.build(edition, None, rows)['key'], second['key'])

    def test_truth_keeps_missing_and_zero_distinct_and_censors_unfinished_day(self):
        edition = SimpleNamespace(as_of=date(2026, 4, 4), terminal_days={
            ('A', 'small_orders'): {date(2026, 4, 1): 0, date(2026, 4, 3): 5, date(2026, 4, 4): 120}
        })
        row = dict(stage='small', model='A', activity='campaign', start='2026-04-01', end='2026-04-08')
        self.assertEqual(lab_inputs.actual_curves(edition, [row, row]),
                         {'campaign': {'small_orders': [0, None, 5]}})
