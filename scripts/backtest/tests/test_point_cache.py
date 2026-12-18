"""Cross-edition reuse must never carry actuals or results from other inputs."""
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
import json
import sys
import tempfile
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import run


class PointTests(TestCase):
    def test_only_identical_inputs_reuse_predictions_and_actuals_are_rescored(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp)
            self.enterContext(patch.object(run.study, 'STORE', store))
            version = self.enterContext(patch.object(run.study, 'engine_version', return_value='one'))
            self.enterContext(patch.object(run, 'browser_runtime', return_value=('node', {})))
            start = self.enterContext(patch.object(run.subprocess, 'Popen'))
            self.enterContext(redirect_stdout(StringIO()))
            inputs = {1: 20, 2: 21}
            aliases = {'B':'2', 'A':'1'}
            truth = {'A': None, 'B': 30}
            edition = SimpleNamespace(signature='original', source_sha256='one', weight_settings={},
                                      terminal=lambda model, metric: truth[model],
                                      payload=lambda day, hour: {'input':inputs[day.day], 'model_aliases': aliases})
            cases = [dict(stage='small', model=model, cutoff=f'2026-12-0{i}') for i, model in enumerate('AB',1)]
            def evaluate(batch):
                edition.signature = batch
                return run.evaluate(edition, cases)
            worker = start.return_value
            worker.wait.return_value = 0
            worker.stdout.readline.return_value = json.dumps([[dict(method='小订预测', metric='small_orders', prediction=25)]])
            self.assertEqual(evaluate('first')[0]['status'], '缺实绩')
            self.assertEqual(worker.stdin.write.call_count, 2)
            truth['A'] = 40
            aliases = {'A':'1', 'B':'2'}
            edition.source_sha256 = 'two'
            self.assertEqual(evaluate('second')[0]['error'], -15)
            start.assert_called_once()
            self.assertEqual(worker.stdin.write.call_count, 2)
            inputs[2] = 22
            evaluate('third')
            self.assertEqual(worker.stdin.write.call_count, 3)
            self.assertEqual(json.loads(worker.stdin.write.call_args.args[0])['cases'], [cases[1]])
            version.return_value = 'two'
            evaluate('third')
            self.assertEqual(worker.stdin.write.call_count, 5)

    def test_official_weights_partition_caches_and_pin_the_running_edition(self):
        initial = {'revision': 0, 'groups': {}}
        changed = {'revision': 1, 'groups': {'small.hourly': {
            'hour_slope': .42, 'hour_progress': .24, 'release_hour': .16, 'series': .1, 'price': .08}}}
        with tempfile.TemporaryDirectory() as tmp, patch.object(run.study, 'STORE', Path(tmp)):
            edition = SimpleNamespace(source_sha256='unchanged', signature='batch', weight_settings=initial)
            before = run.cache_directory(edition)
            pinned = run.study.version(initial)
            with patch('core.score_weights.read_weights', return_value=changed):
                updated = SimpleNamespace(source_sha256='unchanged', signature='batch', weight_settings=changed)
                self.assertNotEqual(run.cache_directory(updated), before)
                self.assertNotEqual(run.study.version(), pinned)
                self.assertEqual(run.cache_directory(edition), before)
                edition.source_sha256 = 'different'
                self.assertNotEqual(run.cache_directory(edition), before)
                self.assertEqual(run.study.version(initial), pinned)

    def test_style_and_research_navigation_are_not_engine_inputs(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(run.study, 'ROOT', Path(tmp)):
            ui = Path(tmp) / 'scripts/generate_html/templates'
            ui.mkdir(parents=True)
            before = run.study.engine_version()
            for name in ('dashboard.css', 'forecast-research.js', 'forecast-live.js'):
                (ui / name).write_text('changed', encoding='utf-8')
            self.assertEqual(run.study.engine_version(), before)
            (ui / 'forecast-math.js').write_text('changed', encoding='utf-8')
            self.assertNotEqual(run.study.engine_version(), before)
