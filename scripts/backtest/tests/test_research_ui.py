"""Exercise the real report handlers in an isolated browser, without business files."""
import os
from pathlib import Path
import sys
import unittest

try:
    from playwright.sync_api import sync_playwright
except ImportError:
    sync_playwright = None

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


@unittest.skipUnless(sync_playwright, 'Playwright is required for report UI tests')
class ResearchUITests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        api = sync_playwright().start()
        cls.addClassCleanup(api.stop)
        channel = os.getenv('FORECAST_TEST_BROWSER') or ('msedge' if sys.platform == 'win32' else None)
        cls.browser = api.chromium.launch(channel=channel, headless=True)
        cls.addClassCleanup(cls.browser.close)

    def page(self, html):
        page = self.browser.new_page()
        page.set_default_timeout(4500)
        self.addCleanup(page.context.close)
        page.route('**/*', lambda route: route.fulfill(content_type='text/html; charset=utf-8', body=html))
        page.goto('http://report.invalid/')
        return page

    def open_search_advanced(self, page):
        adv = page.locator('details[data-search-advanced]')
        if adv.count() and not adv.evaluate('el=>el.open'):
            adv.locator(':scope > summary').click()

    def open_search_tab(self, page, name):
        tab = page.locator(f'[data-search-tab="{name}"]')
        if tab.count() and tab.is_visible():
            tab.click()

    def open_other_params(self, page):
        other = page.locator('details[data-other-params]')
        if other.count() and not other.evaluate('el=>el.open'):
            other.locator(':scope > summary').click()

    def test_verification_progress_keeps_polling(self):
        page = self.page("""<script>
          window.polls=0;
          window.setTimeout=()=>++window.polls;
          window.fetch=async()=>({ok:true,json:async()=>({state:'building',progress:'核对 A 80/400'})});
        </script>""" + (ROOT / 'pending.html').read_text(encoding='utf-8'))
        self.assertEqual(page.evaluate("""()=>{
          const p=document.querySelector('progress');
          return [p.value,p.max,window.polls,document.querySelector('button').hidden];
        }"""), [80, 400, 1, True])

    def test_overview_fleet_filters_share_the_selected_method_and_cutoff(self):
        import json
        import report

        rows = []
        for key, brand, year, actual, prediction in (
            ('a', '问界', 2025, 100, 120), ('b', '智界', 2025, 300, 270), ('c', '问界', 2026, 100, 100),
        ):
            for day in (1, 3):
                for method in ('进度法', '参数法'):
                    if day == 1 and method == '参数法' and key == 'c':
                        continue
                    q = prediction if method == '进度法' and day == 3 else actual
                    rows.append(dict(id=str(len(rows)), stage='launch', model=key, activity=key, brand=brand,
                                     start=f'{year}-01-01', end=f'{year}-01-20', cutoff=f'{year}-01-0{day}',
                                     day=day, label=f'D{day} 收盘', method=method, metric='gross',
                                     actual=actual, prediction=q, error=q-actual))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[])
        page = self.page(report.render_view('测试', '', json.dumps(data)))
        self.assertTrue(page.locator('.annual .fleet-table').is_visible())
        self.assertEqual(page.locator('.views button').evaluate_all("els=>els.map(e=>e.dataset.view)"),
                         ['annual', 'overview', 'matrix', 'ledger'])
        page.locator('[data-view=matrix]').click()
        self.assertTrue(page.locator('.matrix').is_visible())
        self.assertIn('D3 收盘', page.locator('.scope-label').inner_text())
        self.assertIn('同批 3 场', page.locator('.launch-pair').inner_text())
        self.assertIn('90%', page.locator('[data-compare-method="进度法"]').inner_text())
        page.locator('[data-compare-method="参数法"]').click()
        self.assertIn('100%', page.locator('.plan-row').inner_text())
        page.locator('[data-compare-method="进度法"]').click()
        page.locator('[data-view=ledger]').click()
        self.assertEqual(page.locator('#case-table tbody tr').count(), 3)
        self.assertNotIn('D1 收盘', page.locator('#case-table').inner_text())
        page.locator('[data-period=all]').click()
        self.assertEqual(page.locator('#case-table tbody tr').count(), 6)
        page.locator('[data-view=overview]').click()
        self.assertEqual(page.locator('.views button').nth(1).get_attribute('data-view'), 'overview')
        self.assertIn('D3 收盘', page.locator('.impact-context strong').inner_text())
        self.assertIn('进度法', page.locator('.impact-context').inner_text())
        self.assertIn('A 准确率', page.locator('.impacts thead').inner_text())
        self.assertEqual(page.locator('.impact-value').all_inner_texts(), ['-30', '+20', '0'])
        self.assertEqual(page.locator('.impact-bar i').count(), 2)
        self.assertIn('高估 1 场 · 20 台', page.locator('.impact-tools').inner_text())
        page.locator('[data-impact-car]').first.click()
        page.locator('.cutoff-pill').first.click()
        self.assertIn('D1 收盘', page.locator('.single-kpi-card.actual').text_content())
        page.locator('[data-view=back]').click()
        self.assertIn('D3 收盘', page.locator('.scope-label').inner_text())
        page.locator('[data-view=annual]').click()
        annual = page.locator('.fleet-table tbody tr').first.locator('button').last
        self.assertIn('87.5%', annual.inner_text())
        annual.click()
        card = page.locator('.plan-row [data-plan="0"]')
        self.assertIn('净偏差 -10 台', card.inner_text())
        self.assertIn('总量准确率 97.5%', page.locator('.stability').text_content())
        page.locator('[data-view=matrix]').click()
        self.assertEqual(page.locator('.matrix tbody').count(), 2)
        page.locator('[data-fleet-mode="volume"]').click()
        self.assertIn('97.5%', card.inner_text())
        page.locator('[data-view=annual]').click()
        self.assertIn('97.5%', annual.inner_text())
        page.locator('.fleet-plot button').filter(has_text='D1').click()
        self.assertIn('100%', annual.inner_text())
        page.locator('[data-fleet-reset]').click()
        self.assertIn('同批 2 场', page.locator('.launch-pair').inner_text())
        page.locator('[data-view=matrix]').click()
        self.assertEqual(page.locator('.matrix tbody').count(), 3)
        page.locator('[data-view=annual]').click()
        page.select_option('#method', '参数法')
        page.select_option('#point', 'D3 收盘')
        self.assertIn('100%', annual.inner_text())
        self.assertIn('可比 3/3', card.inner_text())

    def test_brand_scope_and_first_comparable_week_on_narrow_screen(self):
        import json
        from datetime import date, timedelta
        import report

        start = date(2026, 1, 5)
        rows = [dict(id=brand, stage='launch', model=brand, activity=brand, brand=brand,
                     start=str(start), cutoff='2026-01-07', day=3, label='D3 收盘',
                     method='进度法', metric='gross', actual=100, prediction=120, error=20)
                for brand in ('智界', '问界')]
        for week in range(1, 17):
            issued = str(start + timedelta(weeks=week-1))
            rows.append(dict(id=str(week), stage='steady', model='智界', activity='智界', brand='智界',
                             periodStart=issued, asOf=issued, week=week, label=f'W{week}',
                             method='滚动平销', metric='4W', actual=100 if week >= 14 else None,
                             prediction=120, error=20 if week >= 14 else None))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[])
        page = self.page(report.render_view('测试', '', json.dumps(data)))
        page.select_option('#brand', '问界')
        page.select_option('#year', '2026')
        page.locator('[data-stage=steady]').click()
        self.assertEqual(page.locator('#brand').input_value(), '问界')
        self.assertEqual(page.locator('.plan-row').count(), 0)
        page.select_option('#brand', '智界')
        page.set_viewport_size({'width':390, 'height':850})
        self.assertIn('智界 · 2026', page.locator('#filterSummary').inner_text())
        self.assertIn('W1 至 W8 · A 可比 0 场', page.locator('#windowStart').text_content())
        self.assertIn('W9 至 W16 · A 可比 1 场', page.locator('#windowStart').text_content())
        page.locator('[data-comparable]').click()
        self.assertIn('W14', page.locator('.scope-label').inner_text())
        self.assertIn('可比 1/1', page.locator('.plan-row').inner_text())
        self.assertTrue(page.evaluate("document.documentElement.scrollWidth<=innerWidth"))
        page.set_viewport_size({'width':1280, 'height':850})
        page.select_option('#year', '')
        self.assertIn('W14', page.locator('.scope-label').inner_text())
        page.select_option('#year', '2026')
        page.locator('[data-stage=launch]').click()
        self.assertIn('智界 · 2026', page.locator('.scope-label').inner_text())

    def test_integrated_cutoffs_follow_explicit_jumps_across_windows(self):
        import json
        from datetime import date, timedelta
        import report

        start = date(2026, 1, 1)
        rows = [dict(id=str(day), stage='launch', model='示例', activity='v', brand='示例',
                     start=str(start), end=str(start + timedelta(days=69)),
                     cutoff=str(start + timedelta(days=day-1)), day=day, label=f'D{day} 收盘',
                     method='参数法', metric='gross', actual=100, prediction=100+day, error=day)
                for day in range(1, 70)]
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[])
        html = report.render_view('测试', '', json.dumps(data))
        page = self.browser.new_page()
        page.set_default_timeout(4500)
        self.addCleanup(page.context.close)
        shell = """<style>body{margin:0}iframe{border:0;width:100%;height:100vh}</style>
        <iframe src="/report?section=single"></iframe><script>
        onmessage=e=>{if(e.data.type==='forecast:open-section')
          e.source.postMessage({type:'forecast:section',section:e.data.values.section},location.origin)};
        </script>"""
        page.route('**/*', lambda route: route.fulfill(content_type='text/html; charset=utf-8',
                   body=html if '/report?' in route.request.url else shell))
        page.goto('http://study.invalid/')
        report_frame = page.frame_locator('iframe')
        active = report_frame.locator('.cutoff-pill[aria-pressed=true]')
        self.assertEqual(active.get_attribute('data-single-entry'), '3')
        report_frame.locator('[data-cutoff-mode]').click()
        self.assertEqual(report_frame.locator('.cutoff-pill').count(), 69)
        page.evaluate("frames[0].postMessage({type:'forecast:section',section:'ledger'},location.origin)")
        report_frame.locator('[data-jump-single="11"]').click()
        report_frame.locator('body.section-single').wait_for()
        self.assertEqual(active.get_attribute('data-single-entry'), '11')
        for width, day in ((1280, '50'), (390, '1'), (390, '69')):
            page.set_viewport_size({'width':width, 'height':850})
            report_frame.locator(f'[data-single-entry="{day}"]').click()
            self.assertEqual(active.get_attribute('data-single-entry'), day)
            self.assertIn(f'D{day} 收盘', report_frame.locator('.single-kpi-card.actual').text_content())
            self.assertTrue(active.evaluate("""el=>{
              const box=el.getBoundingClientRect(),strip=el.parentElement.getBoundingClientRect();
              return box.left>=strip.left-1 && box.right<=strip.right+1 && box.right<=innerWidth+1;
            }"""))

    def search_page(self, *, fragile=False, suite=False, both_days=False, reverse=False, years=False):
        import json
        import report
        import study

        version = study.version()
        rows = []
        for month in range(1, 13):
            start = f'{2026 if years and month > 8 else 2025}-{month:02d}'
            rows.append(dict(id=str(month), stage='launch', model=f'车{month}', activity=f'活动{month}',
                             brand='智界' if month <= 8 else '问界',
                             start=start+'-01', end=start+'-20', cutoff=start+'-03', asOf=start+'-04',
                             settled=start+'-20', day=3, label='D3 收盘', method='进度法', metric='gross',
                             actual=100, prediction=120, baseline=120, error=20, params=version))
        if both_days:
            rows += [dict(r, id=r['id']+'-7', day=7, label='D7 收盘',
                          cutoff=r['start'][:8]+'07', asOf=r['start'][:8]+'08') for r in rows]
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        # Isolate the calculator. The actual report drives the search, holdout and plan controls.
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([['launch.small_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}]]),
          async calculate(r,cfg){
            const tier=cfg.scores?.['launch.small_progress']?.tier;
            return {'进度法/gross':{prediction:tier>50?100:120}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        if reverse:
            mock = mock.replace('async calculate(r,cfg){', """
            async inspect(r,cfg){
              if('actual' in r || r.model==='车12')throw Error('验证信息进入训练');
              let pair=cfg.scores?.['launch.small_progress']?.tier>50?['乙','甲']:['甲','乙'];
              const pool=new Map(['甲','乙'].map(id=>[id,{id,label:id,distance:0,parts:[
                {key:'tier',weight:.5,value:Number(id==='乙')},{key:'price',weight:.5,value:Number(id==='甲')}]}]));
              return {tasks:{'launch.small_progress':()=>({pool,current:()=>pair,choose:v=>pair=v})},
                read:()=>({'进度法/gross':{prediction:pair[0]==='乙'?100:120}})};
            },
            async calculate(r,cfg){""")
        if suite:
            mock = mock.replace("schemas:new Map([", """schemas:new Map([
              ['launch.lock',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}],
              ['launch.direct_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}],""")
            mock = mock.replace("tier>50?100:120", """r.brand==='问界'?130:
              120-(tier>50?10:0)-(cfg.scores?.['launch.direct_progress']?.tier>50?10:0)""")
        if fragile:
            mock = mock.replace('tier>50?', "tier>50 && +r.id<=6?")
        return self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))

    def test_new_plan_and_history_search_have_separate_entry_points(self):
        page = self.search_page()
        for width in (1440, 390):
            page.set_viewport_size(dict(width=width, height=860))
            self.assertEqual(page.get_by_role('button', name='历史寻优', exact=True).count(), 1)
            page.locator('.add-plan').click()
            dialog = page.locator('#parameters')
            for slot in (1, 2):
                dialog.locator(f'[data-trial="{slot}"]').click()
                self.open_other_params(page)
                self.assertTrue(dialog.locator('[name=auto]').is_visible())
                self.assertNotIn('历史寻优', dialog.inner_text())
            dialog.locator('[data-dismiss]').click()
            page.locator('[data-optimize]').click()
            self.assertTrue(dialog.locator('#search-run').is_visible())
            self.assertEqual(dialog.locator('[data-manual]').count(), 0)
            dialog.locator('[data-dismiss]').click()

    def test_inverse_search_shows_training_pairs_and_reopens_without_mixing_strategies(self):
        page = self.search_page(reverse=True)
        page.locator('[data-optimize]').click()
        self.open_search_advanced(page)
        self.assertEqual(page.locator('#search-strategy').input_value(), 'reference')
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.open_search_tab(page, 'details')
        review = page.locator('[data-reference-review]')
        review.locator('summary').click()
        self.assertNotIn('车12', review.inner_text())
        self.assertIn('权重反推', review.inner_text())
        self.assertIn('乙 / 甲', review.inner_text())
        for width in (1440, 390):
            page.set_viewport_size(dict(width=width, height=844))
            self.assertTrue(review.locator('.scroll').evaluate('e=>e.scrollWidth<=e.clientWidth+1'))
            self.assertTrue(page.locator('.drawer-content').evaluate('e=>e.scrollWidth<=e.clientWidth'))
        self.open_search_advanced(page)
        page.select_option('#search-strategy', 'direct')
        self.assertEqual(page.locator('.search-check').count(), 0)
        page.select_option('#search-strategy', 'reference')
        page.locator('#search-use').click()
        page.locator('[data-config="1"]').click()
        self.open_search_advanced(page)
        self.assertEqual(page.locator('#search-strategy').input_value(), 'reference')
        self.assertIn('通过独立验证', page.locator('#search-progress').inner_text())
        self.open_search_tab(page, 'details')
        self.assertEqual(review.count(), 1)

    def test_search_respects_year_and_single_vehicle_even_when_borrowing(self):
        page = self.search_page(reverse=True, years=True)
        page.select_option('#year', '2025')
        page.locator('[data-optimize]').click()
        self.assertIn('训练 5 场 · 独立验证 3 场', page.locator('#search-summary').inner_text())
        page.locator('#parameters [data-dismiss]').click()
        page.select_option('#model', '车7')
        page.locator('[data-optimize]').click()
        self.assertIn('车7', page.locator('#parameters .search-scope').inner_text())
        self.open_search_advanced(page)
        self.assertEqual(page.locator('#search-scope-mode').input_value(), 'boost')
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.open_search_tab(page, 'details')
        self.assertEqual(page.locator('.search-evidence tbody tr').count(), 1)
        page.locator('.search-evidence summary').click()
        self.assertIn('车7', page.locator('.search-evidence').inner_text())
        self.assertIn('独立验证 · 1 场', page.locator('#search-summary').inner_text())
        self.assertNotIn('鸿蒙智行全系', page.locator('#search-summary').inner_text())
        self.assertIn('小样本试算', page.locator('#search-progress').inner_text())

    def test_brand_suite_compares_holdouts_and_exports_relevant_groups_only(self):
        import csv
        page = self.search_page(suite=True)
        page.select_option('#brand', '智界')
        page.locator('[data-optimize]').click()
        self.open_search_advanced(page)
        self.assertEqual(page.locator('#search-group').input_value(), 'suite')
        self.assertNotIn('到锁单率', page.locator('#search-group').inner_text())
        self.assertEqual(page.locator('#search-horizon').input_value(), 'key')
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.open_search_tab(page, 'impact')
        focus = page.locator('.brand-impact > .scroll tbody tr')
        self.assertEqual(focus.count(), 3)
        self.assertIn('+20', focus.nth(0).inner_text())
        self.assertIn('-10', focus.nth(1).inner_text())
        self.assertIn('7/7', focus.nth(2).inner_text())
        page.locator('.brand-impact summary').click()
        self.assertIn('问界', page.locator('.brand-impact details').inner_text())
        for width in (1440, 390):
            page.set_viewport_size(dict(width=width, height=860))
            self.assertTrue(page.locator('#parameters .drawer-content').evaluate('e=>e.scrollWidth<=e.clientWidth'))
            self.assertTrue(page.locator('#search-use-c').evaluate('e=>e.getBoundingClientRect().right<=innerWidth'))
        self.open_search_tab(page, 'weights')
        with page.expect_download() as download:
            page.locator('[data-export-candidate]').click()
        with download.value.path().open(encoding='utf-8-sig', newline='') as file:
            rows = list(csv.DictReader(file))
        self.assertEqual({r['范围'] for r in rows}, {'智界'})
        self.assertEqual({r['评分组标识'] for r in rows}, {'launch.small_progress', 'launch.direct_progress'})
        page.locator('#search-use-c').click()
        self.assertIn('整套', page.locator('[data-plan="2"]').inner_text())
        self.assertIn('其余品牌', page.locator('.brand-line').inner_text())
        self.assertIn('-10', page.locator('.brand-line').inner_text())

    def test_separate_searches_merge_into_one_slot_and_recheck_the_result(self):
        page = self.search_page(suite=True)
        page.select_option('#brand', '智界')
        page.locator('[data-optimize]').click()
        self.open_search_advanced(page)
        page.select_option('#search-group', 'launch.small_progress')
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').click()
        page.locator('[data-config="1"]').click()
        self.open_search_advanced(page)
        page.select_option('#search-group', 'launch.direct_progress')
        page.locator('#search-run').click()
        page.once('dialog', lambda d: d.accept())
        page.locator('#search-use:enabled').click()
        self.assertIn('未独立验证', page.locator('[data-plan="1"]').inner_text())
        page.locator('[data-config="1"]').click()
        self.assertIn('100%', page.locator('.search-check').inner_text())
        self.open_search_tab(page, 'weights')
        summaries = page.locator('#search-weights .search-task summary')
        self.assertEqual(summaries.count(), 2)
        self.assertIn('合并保留', summaries.filter(has_text='小转大进度').inner_text())
        self.assertIn('已调整', summaries.filter(has_text='直接大定进度').inner_text())
        page.locator('[data-manual]').click()
        for group in ('launch.small_progress', 'launch.direct_progress'):
            self.assertGreater(float(page.locator(f'input[name="{group}/tier"]').input_value()), 50)
        self.open_other_params(page)
        self.assertEqual(page.locator('input[name="launch.lock/tier"]').input_value(), '50')

    def test_reversed_merge_keeps_validation_and_joint_details_follow_daily_columns(self):
        page = self.search_page(suite=True, both_days=True)
        page.select_option('#brand', '智界')
        page.locator('[data-optimize]').click()
        self.open_search_advanced(page)
        page.select_option('#search-group', 'launch.direct_progress')
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').click()
        page.locator('[data-config="1"]').click()
        self.open_search_advanced(page)
        page.select_option('#search-group', 'suite')
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.assertIn('通过独立验证', page.locator('#search-progress').inner_text())
        page.once('dialog', lambda dialog: dialog.accept())
        page.locator('#search-use').click()
        self.assertNotIn('未独立验证', page.locator('[data-plan="1"]').inner_text())
        page.select_option('#point', 'D7 收盘')
        self.assertIn('D7 收盘', page.locator('.scope-label').inner_text())
        page.locator('[data-config="1"]').click()
        self.open_search_advanced(page)
        self.assertEqual(page.locator('#search-horizon').input_value(), 'key')
        self.assertIn('通过独立验证', page.locator('#search-progress').inner_text())
        self.open_search_tab(page, 'details')
        self.assertEqual(page.locator('.search-evidence tbody tr').count(), 16)
        self.open_search_advanced(page)
        page.select_option('#search-horizon', 'single')
        self.assertEqual(page.locator('.search-check').count(), 0)

    def test_fleet_breakdown_and_manual_parameter_export(self):
        import csv
        page = self.search_page()
        page.locator('[data-optimize]').click()
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.open_search_tab(page, 'impact')
        self.assertIn('分品牌影响', page.locator('.brand-impact').inner_text())
        self.assertIn('4/4', page.locator('.brand-impact tr').filter(has_text='问界').inner_text())
        self.assertIn('0/0', page.locator('.brand-impact tr').filter(has_text='智界').inner_text())
        page.locator('#parameters [data-dismiss]').click()
        page.locator('.add-plan').click()
        self.open_other_params(page)
        page.select_option('[name=auto]', 'fixed')
        page.fill('[name=main]', '0')
        page.fill('[name=weekend]', '1.22')
        with page.expect_download() as download:
            page.locator('[data-export-plan]').click()
        with download.value.path().open(encoding='utf-8-sig', newline='') as file:
            params = {r['指标标识']: r['方案值'] for r in csv.DictReader(file) if r['评分组']=='试算参数'}
        self.assertEqual((params['main'], params['auxiliary']), ('0', '100'))
        self.assertEqual((params['weekend'], params['holiday']), ('1.22', '1.3'))

    def test_fragile_candidate_is_a_flagged_trial_and_cannot_overwrite_b_silently(self):
        page = self.search_page(fragile=True)
        page.select_option('#brand', '智界')
        page.locator('[data-compare]').click()
        self.assertTrue(page.locator('[data-start-rules]').is_disabled())
        self.assertNotIn('固定 D1/D2', page.locator('.rule-picker').inner_text())
        page.locator('#parameters .drawer-end [data-dismiss]').click()
        self.assertEqual(page.locator('[data-plan]').count(), 1)
        self.assertEqual(page.locator('.job').count(), 0)
        page.locator('[data-optimize]').click()
        page.locator('#search-run').click()
        page.locator('#search-use-c:enabled').wait_for()
        self.assertIn('验证未通过', page.locator('#search-progress').inner_text())
        self.open_search_tab(page, 'details')
        self.assertEqual(page.locator('.search-evidence tbody tr').count(), 8)
        page.locator('#search-use-c').click()
        self.assertIn('验证未通过', page.locator('[data-plan="2"]').inner_text())
        self.assertEqual(page.locator('[data-plan="1"]').count(), 0)
        page.locator('[data-view=matrix]').click()
        self.assertEqual(page.locator('.matrix tbody').count(), 3)
        page.locator('[data-config="2"]').click()
        self.assertTrue(page.locator('#search-use-c').is_disabled())
        page.locator('#search-use').click()
        self.assertIn('验证未通过', page.locator('[data-plan="1"]').inner_text())
        self.assertIn('B、C 试算参数相同', page.locator('.sample-status').inner_text())
        page.locator('[data-config="1"]').click()
        page.locator('#search-run').click()
        page.once('dialog', lambda dialog: dialog.dismiss())
        page.locator('#search-use').click()
        self.assertTrue(page.locator('#parameters').is_visible())

    def test_search_scopes_and_validated_plan_keep_training_out_of_results(self):
        page = self.search_page()
        page.select_option('#brand', '智界')
        page.locator('[data-optimize]').click()
        self.assertEqual(page.locator('#search-brand').input_value(), '智界')
        self.assertIn('训练 5 场 · 独立验证 3 场', page.locator('#search-summary').inner_text())
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.open_search_tab(page, 'details')
        self.assertEqual(page.locator('.search-evidence tbody tr').count(), 8)
        page.select_option('#search-brand', '问界')
        self.assertFalse(page.locator('#search-run').is_disabled())
        self.assertIn('开始小样本试算', page.locator('#search-run').inner_text())
        self.assertIn('小样本试算', page.locator('#search-summary').inner_text())
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.assertIn('小样本试算', page.locator('#search-progress').inner_text())
        page.select_option('#search-brand', '')
        self.assertIn('训练 8 场 · 独立验证 4 场', page.locator('#search-summary').inner_text())
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        # Full line runs 2-round minimal-perturbation tie-break (tier=55); 问界 small-sample trial stays 1-round (tier=60).
        self.open_search_tab(page, 'details')
        self.assertIn('与问界的候选权重不同', page.locator('.search-cross').inner_text())
        self.assertEqual(page.locator('.search-evidence tbody tr').count(), 12)
        page.locator('#search-use').click()
        page.wait_for_function("()=>document.querySelector('[data-job]')?.innerText.includes('完成')")
        self.assertEqual(page.locator('#brand').input_value(), '智界')
        self.assertIn('没有共同的留出验证活动', page.locator('#results').inner_text())
        page.locator('[data-holdout]').click()
        self.assertIn('可比 4/4', page.locator('[data-plan="0"]').inner_text())
        self.assertIn('100%', page.locator('[data-plan="1"]').inner_text())
        page.locator('[data-view=overview]').click()
        self.assertEqual(page.locator('.impacts tbody tr').count(), 4)
        self.assertEqual(page.locator('.impact-bar.improved').count(), 4)
        page.locator('[data-validation]').click()
        self.assertIn('可比 12/12', page.locator('[data-plan="1"]').inner_text())
        page.locator('[data-view=matrix]').click()
        self.assertEqual(page.locator('.matrix tbody').count(), 12)
        page.locator('[data-validation]').click()
        self.assertEqual(page.locator('.matrix tbody').count(), 4)

    def test_saved_plans_d3(self):
        import json
        for width in (1280, 390):
            page = self.search_page()
            page.set_viewport_size(dict(width=width, height=820))
            plans = [dict(id=str(i), name=f'权重{i}', stage='launch', metric='gross', method='进度法',
                          label='D3 收盘' if i != 3 else 'D4 收盘',
                          config={'scores': {'launch.small_progress': {'tier': 50+i, 'price': 50-i}}})
                     for i in (1, 2, 3)]
            page.route('**/api/backtest', lambda route: route.fulfill(
                content_type='application/json', body=json.dumps(dict(plans=plans))))
            page.locator('[data-view=overview]').click()
            self.assertTrue(page.locator('.impact-context strong').evaluate(
                'el=>el.getBoundingClientRect().right<=innerWidth'))
            page.locator('[data-compare]').click()
            page.locator('[name=planC]:enabled').wait_for()
            self.assertEqual(page.locator('[name=planC] option').count(), 3)
            self.assertTrue(page.locator('.rule-picker').evaluate('el=>el.scrollWidth<=el.clientWidth+1'))
            page.select_option('[name=planC]', '2')
            self.assertTrue(page.locator('[name=planB] option[value="2"]').evaluate("el=>el.disabled"))
            if width == 1280:
                page.select_option('[name=planB]', '1')
            page.locator('[data-start-rules]').click()
            self.assertIn('权重2', page.locator('[data-plan="2"]').inner_text())
            self.assertEqual(page.locator('[data-plan="1"]').count(), int(width == 1280))
            self.assertIn('C 准确率', page.locator('.impacts thead').inner_text())

    def test_rules_compare_same_launch_samples_and_show_terminal_locks(self):
        page = self.page("""<select id="stage"><option>launch</option></select>
            <main id="results"></main><dialog id="parameters"></dialog>""")
        page.add_script_tag(content=(ROOT / 'car_insights.js').read_text(encoding='utf-8'))
        page.add_script_tag(content=(ROOT / 'weight_search.js').read_text(encoding='utf-8'))
        page.add_script_tag(content=(ROOT / 'comparison.js').read_text(encoding='utf-8'))
        page.add_script_tag(content=(ROOT / 'portfolio.js').read_text(encoding='utf-8'))
        page.evaluate("""()=>{
          // Force partial updates, including the first result after the empty trend.
          window.calculated=[];
          window.SavedPlans={create:()=>({mount(){},button:()=>'',list:async()=>[70,80].map(main=>({
            id:String(main),name:'权重'+main,stage:'launch',metric:'lock',method:'参数法',label:'D4 收盘',config:{main}
          }))})};
          window.PlanStorage={client:()=>null};
          let clock=0;
          performance.now=()=>clock+=3100;
          const rows=[3,4].map(day=>({id:String(day),activity:'v',stage:'launch',metric:'lock',
            model:'v',day,method:'参数法',label:'D'+day+' 收盘',prediction:120,baseline:120,
            referenceKey:'A',actual:100,asOf:'2026-01-0'+(day+1)}));
          window.ComparisonReplay={
            pointKey:r=>r.id,metricKey:r=>'q',dateKey:r=>r.id,
            create:()=>({schemas:new Map(),async calculate(row,cfg){
              if(cfg.main)window.calculated.push([cfg.main,row.id]);
              this.schemas.set('launch.lock',{defaults:{tier:1},labels:{tier:'车型'}});
              return {q:{prediction:cfg.main===70?110:cfg.main===80?100:120,
                referenceKey:cfg.main===70?row.id:'A',series:[]}};
            }})
          };
          const el=id=>document.getElementById(id);
          const data={inputs:{key:'abc',points:{3:1,4:1}},stages:{launch:'首销'},metrics:{lock:'首销期锁单'}};
          const render=()=>{
            lab.choose(rows,[{label:'D4 收盘'}],r=>({row:r}),[rows[1]],['参数法']);
            el('results').innerHTML=lab.toolbar()+lab.annual()+'<div id="single"></div>';
            lab.after();
          };
          const fleet=Portfolio.create({escape:String,num:String,pct:n=>n+'%',delta:String,paired:ComparisonLab.paired});
          const lab=ComparisonLab.create({data,rows,fleet,setTarget:()=>{},el,escape:String,num:String,pct:n=>n+'%',delta:String,
            accuracy:()=>0,render,partial:()=>{}});
          render();
        }""")
        page.locator('[data-compare]').click()
        self.assertEqual(page.evaluate('calculated'), [])
        page.select_option('[name=planB]', '70')
        page.select_option('[name=planC]', '80')
        page.locator('[data-start-rules]').click()
        page.wait_for_function("""()=>document.querySelectorAll('.job').length===2&&
          [...document.querySelectorAll('.job')].every(n=>n.innerText.includes('完成'))""")
        self.assertEqual(page.locator('[data-common]').get_attribute('aria-pressed'), 'true')
        # Source order is D3, D4. Both trials should start with the visible D4.
        for scoring in (70, 80):
            self.assertEqual(page.evaluate("s=>calculated.find(([key])=>key===s)?.[1]", scoring), '4')
        self.assertIn('当前列已算 1/1', page.locator('.job').first.inner_text())
        self.assertIn('WAPE 10%', page.locator('.stability div').nth(1).text_content())
        self.assertIn('100%', page.locator('.fleet-table button').first.inner_text())
        page.locator('[data-fleet-mode=gain]').click()
        self.assertEqual(page.locator('.fleet-legend span').all_inner_texts(), ['B 10', 'C 20'])
        self.assertIn('较前日换车 100%', page.locator('.stability div').nth(1).text_content())
        self.assertIn('较前日换车 0%', page.locator('.stability div').nth(2).text_content())
        self.assertEqual(page.locator('.terminal-lock b').all_text_contents(), ['100','120','110','100'])
        page.locator('.comparison-tools [data-config]').first.click()
        self.assertEqual(page.locator('[name=scoring]').count(), 0)
        self.open_other_params(page)
        self.assertEqual(page.locator('[name=main]').input_value(), '80')
        self.assertEqual(page.locator('[data-group="launch.lock"][open]').count(), 1)
        page.locator('[data-trial="1"]').click()
        self.open_other_params(page)
        self.assertEqual(page.locator('[name=main]').input_value(), '70')
        page.locator('[data-dismiss]').click()
        self.assertEqual(page.locator('[data-compare]').count(), 1)

    def steady_page(self, *, integrated=False):
        page = self.page("""
            <select id="stage"><option>steady</option></select><select id="metric"><option>4W</option></select>
            <main id="results"></main>
            <dialog id="parameters"></dialog>""")
        page.add_script_tag(content=(ROOT / 'car_insights.js').read_text(encoding='utf-8'))
        page.add_script_tag(content=(ROOT / 'weight_search.js').read_text(encoding='utf-8'))
        page.add_script_tag(content=(ROOT / 'comparison.js').read_text(encoding='utf-8'))
        # Only the expensive replay engine is stubbed. Initialization requires
        # executing it even when every point has a precomputed baseline.
        page.evaluate("""integrated=>{
          document.body.classList.toggle('section-single', integrated);
          window.production={steady:['m']};
          const rows=[0,1,2,3].map(i=>({id:String(i),activity:'v'+i,stage:'steady',metric:'4W',
              model:'v'+i,week:1,method:'m',label:'W1',prediction:100,baseline:i?100:99,
              mismatch:i===0,actual:100,check:'异常',asOf:'2026-01-01'}));
          window.ComparisonReplay={
            pointKey:r=>r.id,metricKey:r=>'q',dateKey:r=>r.id,
            create:()=>({schemas:new Map(),async calculate(row,cfg){
              this.schemas.set('steady',{defaults:{tier:1},labels:{tier:'车型'}});
              return {q:{prediction:cfg.trend??100,series:[['W1',cfg.trend??100]]}};
            }})
          };
          const el=id=>document.getElementById(id);
          const data={inputs:{points:rows.map(()=>({targets:[0]}))},stages:{steady:'平销'},metrics:{}};
          const render=()=>{
            lab.choose(rows,[{label:'W1'}],r=>({row:r}),rows,['m']);
            el('results').innerHTML=lab.toolbar()+'<button class="heat" data-entry="1" data-column="W1">v1</button><div id="single"></div>';
            lab.after();
          };
          const lab=ComparisonLab.create({data,rows,el,integrated,escape:String,num:String,pct:String,delta:String,
            accuracy:()=>0,render,partial:()=>{}});
          render();
        }""", integrated)
        return page

    def test_single_car_can_add_c_before_b_without_enrolling_either_in_overview(self):
        page = self.steady_page(integrated=True)
        page.locator('.heat').click()
        page.add_style_tag(content=(ROOT / 'report.css').read_text(encoding='utf-8'))
        cards = page.locator('.single-kpi-grid')
        buttons = cards.locator('button')
        legend = page.locator('#plan-curve .curve-head span')
        self.assertEqual(cards.locator('.actual').count(), 1)
        self.assertEqual(buttons.evaluate_all("nodes=>nodes.map(n=>n.dataset.plan||n.dataset.config)"), ['0','1','2'])
        self.assertEqual(cards.locator('.add').evaluate_all("nodes=>nodes.map(n=>getComputedStyle(n).borderStyle)"),
                         ['dashed', 'dashed'])
        self.assertEqual(legend.all_text_contents(), ['实绩', '方案 A'])
        for index, value in ((2, '50'), (1, '80')):
            cards.locator(f'.add[data-config="{index}"]').click()
            self.assertEqual(page.locator('[data-trial][aria-pressed=true]').get_attribute('data-trial'), str(index))
            page.locator('input[name=trend]').fill(value)
            page.locator('[value=single]').click()
            self.assertEqual(buttons.nth(index).get_attribute('data-plan'), str(index))
            self.assertIn(value, buttons.nth(index).locator('strong').inner_text())
            self.assertEqual(legend.all_text_contents(), ['实绩', '方案 A'] + (['方案 B'] if index == 1 else []) + ['方案 C'])
        self.assertEqual(cards.locator('.add').count(), 0)
        self.assertEqual(page.locator('.plan-row [data-plan]').count(), 1)

        cards.locator('[data-plan="2"]').click()
        self.assertEqual(cards.locator('.current').get_attribute('data-plan'), '2')
        page.locator('.single-workbench-bar [data-config]').click()
        self.assertEqual(page.locator('[data-trial][aria-pressed=true]').get_attribute('data-trial'), '2')
        self.assertEqual(page.locator('[name=trend]').input_value(), '50')

    def test_removing_preview_keeps_other_car_and_global_results(self):
        page = self.steady_page(integrated=True)
        page.locator('.heat').click()
        page.locator('.add-plan[data-config="1"]').click()
        page.fill('[name=trend]', '85')
        page.click('[value=quick]')
        page.wait_for_function("()=>document.querySelector('[data-job]')?.innerText.includes('完成')")
        global_card = page.locator('.plan-row [data-plan="1"]')
        before = global_card.inner_text()
        trial = page.locator('.single-kpi-grid [data-plan="1"] strong')
        edit = page.locator('.single-workbench-bar [data-config]')
        car = page.locator('[data-single-car]')
        edit.click()
        self.assertEqual(page.locator('[data-drop]').count(), 0)
        page.fill('[name=trend]', '65')
        page.click('[value=single]')
        car.select_option('v2')
        edit.click()
        self.assertEqual(page.locator('[name=trend]').input_value(), '85')
        page.fill('[name=trend]', '70')
        page.click('[value=single]')
        car.select_option('v1')
        self.assertIn('65', trial.inner_text())
        edit.click()
        page.click('[data-drop]')
        self.assertIn('85', trial.inner_text())
        car.select_option('v2')
        self.assertIn('70', trial.inner_text())
        self.assertEqual(global_card.inner_text(), before)
        self.assertIn('完成', page.locator('[data-job]').inner_text())
        page.locator('.comparison-tools [data-config]').first.click()
        self.assertEqual(page.locator('[name=trend]').input_value(), '85')

    def test_mismatch_first_and_single_car_preview_keeps_completed_plan(self):
        page = self.steady_page()
        page.locator('.add-plan[data-config="1"]').click()
        trend = page.locator('input[name=trend]')
        trend.fill('80')
        page.locator('[value=quick]').click()
        page.wait_for_function("()=>document.querySelector('[data-job]')?.innerText.includes('完成')")
        page.locator('.heat').click()
        card = page.locator('[data-plan="1"]')
        before = card.inner_text()
        self.assertIn('可比 3/4', before)
        page.locator('.comparison-tools [data-config]').first.click()
        trend.fill('65')
        page.locator('[data-trial="2"]').click()
        trend.fill('50')
        page.locator('[value=single]').click()
        page.wait_for_function("()=>document.querySelector('#plan-table')?.innerText.includes('50')")
        self.assertEqual(card.inner_text(), before)
        self.assertEqual(page.locator('.plan-row [data-plan="2"]').count(), 0)
        page.locator('.comparison-tools [data-config]').first.click()
        self.assertEqual(trend.input_value(), '65')

    def test_search_objective_switch_and_reference_swap_diff(self):
        import json
        import report
        import study

        version = study.version()
        rows = []
        for month in range(1, 11):
            start = f'2025-{month:02d}'
            is_huge = month in (1, 8)
            actual = 100000 if is_huge else 2000
            pred = 120000 if is_huge else 2400
            rows.append(dict(
                id=str(month), stage='launch', model=f'车{month}', activity=f'活动{month}',
                brand='问界' if is_huge else '智界',
                start=start+'-01', end=start+'-20', cutoff=start+'-03', asOf=start+'-04',
                settled=start+'-20', day=3, label='D3 收盘', method='进度法', metric='gross',
                actual=actual, prediction=pred, baseline=pred, error=pred-actual, params=version,
                referenceKey='[["老参考"]]'
            ))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([['launch.small_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}]]),
          async calculate(r,cfg){
            const tier=cfg.scores?.['launch.small_progress']?.tier;
            const huge=r.actual===100000;
            if(tier===60)return {'进度法/gross':{prediction:huge?110000:2600,referenceKey:'[["高档位参考"]]'}};
            if(tier===40)return {'进度法/gross':{prediction:huge?125000:2000,referenceKey:'[["低档位参考"]]'}};
            return {'进度法/gross':{prediction:r.baseline,referenceKey:'[["老参考"]]'}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        page = self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))
        page.locator('[data-optimize]').click()
        self.open_search_advanced(page)
        self.assertEqual(page.locator('#search-objective').input_value(), 'volume')
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.assertIn('换参考车', page.locator('#search-summary').inner_text())
        self.open_search_tab(page, 'details')
        page.locator('.search-evidence summary').click()
        self.assertIn('老参考 → 高档位参考', page.locator('.search-evidence').inner_text())
        self.open_search_advanced(page)
        page.select_option('#search-objective', 'equal')
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.assertIn('场均准确率', page.locator('#search-summary').inner_text())
        self.open_search_tab(page, 'details')
        page.locator('.search-evidence summary').click()
        self.assertIn('老参考 → 低档位参考', page.locator('.search-evidence').inner_text())

    def steady_search_page(self, *, zero=False):
        import json
        from datetime import date, timedelta
        import report
        import study

        version = study.version()
        rows = []
        for car in ('车A', '车B'):
            for b in range(5):
                as_of = date(2025, 1, 6) + timedelta(days=b * 35)
                settled = as_of + timedelta(days=27)
                rows.append(dict(
                    id=f'{car}-{b}', stage='steady', model=car, activity=f'steady|{car}|2024-10-01',
                    brand='问界' if car == '车A' else '智界',
                    periodStart=str(as_of), periodEnd=str(settled), cutoff=str(as_of - timedelta(days=1)), asOf=str(as_of), settled=str(settled),
                    week=b * 5 + 1, label=f'W{b * 5 + 1}', method='滚动平销', metric='4W',
                    actual=100, prediction=120, baseline=120, error=20, params=version
                ))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([['steady',{defaults:{tier:.5,node:.5},labels:{tier:'档位',node:'节点'}}]]),
          async calculate(r,cfg){
            return {'滚动平销/4W':{prediction:cfg.trend===45?100:cfg.trend===50?108:125}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        if zero:
            mock = mock.replace('cfg.trend===45', 'cfg.trend===0')
        return self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))

    def test_steady_suite_reports_zero_trend_as_adjusted(self):
        page = self.steady_search_page(zero=True)
        page.locator('[data-optimize]').click()
        self.open_search_advanced(page)
        page.select_option('#search-group', 'suite')
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.open_search_tab(page, 'weights')
        rolling = page.locator('.search-task').filter(has_text='趋势延续系数')
        self.assertIn('已调整', rolling.locator('summary').inner_text())
        if not rolling.evaluate('el=>el.open'):
            rolling.locator('summary').click()
        self.assertEqual(rolling.locator('tbody tr').first.locator('td').last.inner_text(), '0%')

    def test_steady_search_defaults_to_rolling_params_and_commits_trend(self):
        page = self.steady_search_page()
        page.locator('[data-optimize]').click()
        self.open_search_advanced(page)
        self.assertEqual(page.locator('#search-group').input_value(), 'steady.params')
        self.assertIn('不重叠 4 周窗口', page.locator('.search-method').inner_text())
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.open_search_tab(page, 'weights')
        self.assertIn('45%', page.locator('.search-params').inner_text())
        page.locator('#search-use').click()
        page.wait_for_function("()=>document.querySelector('[data-job]')?.innerText.includes('完成')")
        self.assertIn('平销参数', page.locator('[data-plan="1"]').inner_text())

    def test_tiny_brand_auto_switches_to_fleet_boost_and_can_toggle_only(self):
        import json
        import report
        import study

        version = study.version()
        rows = []
        for month in range(1, 11):
            start = f'2025-{month:02d}'
            brand = '尊界' if month in (3, 8) else '智界'
            rows.append(dict(
                id=str(month), stage='launch', model=f'{brand}{month}', activity=f'活动{month}',
                brand=brand, start=start+'-01', end=start+'-20', cutoff=start+'-03', asOf=start+'-04',
                settled=start+'-20', day=3, label='D3 收盘', method='进度法', metric='gross',
                actual=100, prediction=120, baseline=120, error=20, params=version
            ))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([['launch.small_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}]]),
          async calculate(r,cfg){
            const tier=cfg.scores?.['launch.small_progress']?.tier;
            if(tier===60)return {'进度法/gross':{prediction:r.brand==='尊界'?135:110}};
            if(tier===40)return {'进度法/gross':{prediction:r.brand==='尊界'?100:122}};
            return {'进度法/gross':{prediction:r.baseline}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        page = self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))
        page.select_option('#brand', '尊界')
        page.locator('[data-optimize]').click()
        self.open_search_advanced(page)
        self.assertEqual(page.locator('#search-scope-mode').input_value(), 'boost')
        self.assertIn('已自动切换', page.locator('#search-summary').inner_text())
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.open_search_tab(page, 'impact')
        self.assertIn('本品牌专项 · 尊界', page.locator('.search-focus').inner_text())
        self.open_search_tab(page, 'details')
        page.locator('.search-evidence summary').click()
        self.assertIn('本品牌', page.locator('.search-evidence').inner_text())
        self.open_search_advanced(page)
        page.select_option('#search-scope-mode', 'only')
        self.assertTrue(page.locator('#search-run').is_disabled())
        self.assertIn('不足 3 场', page.locator('#search-progress').inner_text())

    def test_single_car_multi_cutoff_trial_overall_accuracy_and_reference_comparison(self):
        import json
        from datetime import date, timedelta
        import report
        import study

        version = study.version()
        start = date(2025, 11, 1)
        ref_a = '[["small|智界s72025|智界s72025|2024-11-12|小订首销平销by天","small|问界m52024|问界m52024|2024-04-17|小订首销平销by天"]]'
        rows = [
            dict(id='ref-1', stage='small', model='智界 S7 2025款', activity='s7-2025', brand='智界',
                 start='2024-11-12', end='2024-12-01', cutoff='2024-11-12', asOf='2024-11-13',
                 settled='2024-12-01', day=1, label='D1 收盘', method='小订预测', metric='small_orders',
                 actual=10000, prediction=10000, baseline=10000, error=0, params=version, referenceKey=ref_a),
        ]
        for day, pred in ((1, 12000), (3, 11000), (7, 10500), (14, 10200)):
            cutoff = start + timedelta(days=day - 1)
            rows.append(dict(
                id=f'd{day}', stage='small', model='智界 RX 2027款', activity='rx-2027', brand='智界',
                start=str(start), end=str(start + timedelta(days=30)), cutoff=str(cutoff), asOf=str(cutoff + timedelta(days=1)),
                settled=str(start + timedelta(days=30)), day=day, label=f'D{day} 收盘',
                method='小订预测', metric='small_orders', actual=10000, prediction=pred, baseline=pred,
                error=pred - 10000, params=version, referenceKey=ref_a
            ))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([
            ['small',{defaults:{d1:.5,size:.5},labels:{d1:'D1',size:'累计'}}],
            ['small.daily',{defaults:{days:1},labels:{days:'天数'}}],
            ['small.hourly',{defaults:{release_hour:1},labels:{release_hour:'发布时间'}}]
          ]),
          async calculate(r,cfg){
            const swapped=cfg.main===100;
            const ref=swapped?'[["small|智界r72024|智界r72024|2024-09-10|小订首销平销by天"]]':r.referenceKey;
            const p=swapped?10000:r.baseline;
            return {'小订预测/small_orders':{prediction:p,referenceKey:ref,series:[[r.asOf,100]]}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        page = self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))
        # In matrix view, verify the new 全时点整体 column shows overall accuracy across all 4 cutoffs.
        # Actual sum=40000, absErr=2000+1000+500+200=3700 -> 1 - 3700/40000 = 90.75 -> 90.8%
        page.locator('[data-view=matrix]').click()
        self.assertIn('全时点整体', page.locator('.matrix thead').inner_text())
        rx_row = page.locator('.matrix tbody').filter(has_text='智界 RX 2027款')
        self.assertIn('90.8%', rx_row.locator('.overall-col .heat.overall').inner_text())
        # Clicking 全时点整体 enters the focused single-car view.
        rx_row.locator('.overall-col .heat.overall').click()
        # Simulate integrated frame mode to verify focused single-car layout hiding summary-panel.
        page.evaluate("document.body.classList.add('integrated','section-single')")
        self.assertFalse(page.locator('.summary-panel').is_visible())
        self.assertIn('本车全时点整体', page.locator('#car-overall').inner_text())
        self.assertIn('90.8%', page.locator('#car-overall').inner_text())
        self.assertIn('智界 S7 2025款', page.locator('#plan-refs').inner_text())
        self.assertNotIn('small|', page.locator('#plan-refs').inner_text())
        # Open 本车试算 and verify smart grouping + multi-cutoff buttons.
        page.locator('.single-workbench-bar [data-config]').click()
        self.assertEqual(page.locator('[value="single-quick"]').count(), 1)
        self.assertEqual(page.locator('[value="single-all"]').count(), 1)
        self.assertTrue(page.locator('[data-group="small"]').evaluate('el=>el.open'))
        self.assertFalse(page.locator('[data-group="small.hourly"]').evaluate('el=>el.open'))
        self.assertFalse(page.locator('[data-group="small.daily"]').evaluate('el=>el.open'))
        self.open_other_params(page)
        page.select_option('[name=auto]', 'fixed')
        page.fill('[name=main]', '100')
        page.locator('[value="single-quick"]').click()
        page.wait_for_function("()=>document.querySelector('#car-overall')?.innerText.includes('100%')")
        self.assertIn('已换参考车', page.locator('.single-kpi-grid [data-plan="1"]').inner_text())
        self.assertIn('已换车', page.locator('#plan-refs').inner_text())
        page.locator('.cutoff-pill').filter(has_text='D7 收盘').click()
        page.wait_for_function("()=>document.querySelector('.single-kpi-grid [data-plan=\"1\"]')?.innerText.includes('10,000')")
        page.locator('[data-discard="1"]').click()
        self.assertEqual(page.locator('.single-kpi-grid [data-plan="1"]').count(), 0)
        self.assertIn('90.8%', page.locator('#car-overall').inner_text())

    def test_sample_manifest_shows_exclusions_and_joint_works_from_relative_column(self):
        import json
        import report
        import study

        version = study.version()
        rows = []
        for month in range(1, 9):
            start = f'2025-{month:02d}'
            settled = f'{start}-20'
            if month == 5:
                settled = '2025-06-15'
            rows.append(dict(
                id=str(month), stage='launch', model=f'智界车{month}', activity=f'活动{month}',
                brand='智界', start=start+'-01', end=start+'-20', cutoff=start+'-03', asOf=start+'-04',
                settled=settled, day=3, label='D3 收盘', method='进度法', metric='gross',
                actual=100, prediction=120, baseline=120, error=20, params=version
            ))
        rows.extend([
            dict(id='pend', stage='launch', model='待结算车', activity='act-pend', brand='智界',
                 start='2025-09-01', end='2025-09-20', cutoff='2025-09-03', asOf='2025-09-04',
                 settled='2025-09-20', day=3, label='D3 收盘', method='进度法', metric='gross',
                 actual=None, prediction=120, baseline=120, error=None, pending=True, params=version),
            dict(id='mis', stage='launch', model='异常车', activity='act-mis', brand='智界',
                 start='2025-09-02', end='2025-09-21', cutoff='2025-09-04', asOf='2025-09-05',
                 settled='2025-09-21', day=3, label='D3 收盘', method='进度法', metric='gross',
                 actual=100, prediction=120, baseline=110, error=20, mismatch=True, check='不一致', params=version),
            dict(id='tiny1', stage='launch', model='尊界样本1', activity='act-t1', brand='尊界',
                 start='2025-10-01', end='2025-10-20', cutoff='2025-10-03', asOf='2025-10-04',
                 settled='2025-10-20', day=3, label='D3 收盘', method='进度法', metric='gross',
                 actual=100, prediction=120, baseline=120, error=20, params=version),
        ])
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([['launch.small_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}]]),
          async calculate(r,cfg){
            return {'进度法/gross':{prediction:cfg.scores?.['launch.small_progress']?.tier>50?100:120}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        page = self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))
        # Open search from relative column '结束前7天' — joint search must stay enabled!
        page.select_option('#brand', '智界')
        page.locator('[data-view=matrix]').click()
        rel_cell = page.locator('.matrix thead th').filter(has_text='结束前7天')
        if rel_cell.count():
            page.locator('.matrix tbody td[data-col="结束前7天"]').first.click()
        page.locator('[data-optimize]').click()
        self.open_search_advanced(page)
        self.assertEqual(page.locator('#search-horizon').input_value(), 'key')
        self.assertFalse(page.locator('#search-run').is_disabled())
        manifest = page.locator('[data-sample-manifest]')
        if not manifest.evaluate('el=>el.open'):
            manifest.locator('summary').click()
        text = manifest.inner_text()
        self.assertIn('待结算车', text)
        self.assertIn('活动尚未结算', text)
        self.assertIn('异常车', text)
        self.assertIn('方案 A 核对异常', text)
        self.assertIn('智界车5', text)
        self.assertIn('时间重叠', text)
        # Switch to tiny brand: auto-boost keeps manifest open (or expands if closed) and shows borrowed helpers.
        page.select_option('#search-brand', '尊界')
        self.open_search_advanced(page)
        self.assertEqual(page.locator('#search-scope-mode').input_value(), 'boost')
        if not manifest.evaluate('el=>el.open'):
            manifest.locator('summary').click()
        self.assertIn('全系借力', manifest.inner_text())
        self.assertIn('智界车1', manifest.inner_text())
        page.select_option('#search-scope-mode', 'only')
        self.assertTrue(manifest.evaluate('el=>el.open'))
        self.assertTrue(page.locator('#search-run').is_disabled())
        for width in (1440, 390):
            page.set_viewport_size(dict(width=width, height=860))
            self.assertTrue(page.locator('#parameters .drawer-content').evaluate('e=>e.scrollWidth<=e.clientWidth+1'))

    def test_full_stage_brand_export_and_slot_overlap_preview(self):
        import csv
        import json
        from datetime import date, timedelta
        import report
        import study

        version = study.version()
        rows = []
        for month in range(1, 9):
            start = f'2025-{month:02d}'
            rows.append(dict(
                id=f'sm-{month}', stage='small', model=f'智界S{month}', activity=f'sm-{month}',
                brand='智界', start=start+'-01', end=start+'-10', cutoff=start+'-03', asOf=start+'-04',
                settled=start+'-10', day=3, label='D3 收盘', method='小订预测', metric='small_orders',
                actual=100, prediction=120, baseline=120, error=20, params=version
            ))
            rows.append(dict(
                id=f'la-{month}', stage='launch', model=f'智界L{month}', activity=f'la-{month}',
                brand='智界', start=start+'-01', end=start+'-20', cutoff=start+'-03', asOf=start+'-04',
                settled=start+'-20', day=3, label='D3 收盘', method='进度法', metric='gross',
                actual=100, prediction=120, baseline=120, error=20, params=version
            ))
        for b in range(5):
            as_of = date(2025, 1, 6) + timedelta(days=b * 35)
            settled = as_of + timedelta(days=27)
            rows.append(dict(
                id=f'st-{b}', stage='steady', model='智界S1', activity='steady|智界S1',
                brand='智界', periodStart=str(as_of), periodEnd=str(settled),
                cutoff=str(as_of - timedelta(days=1)), asOf=str(as_of), settled=str(settled),
                week=b * 5 + 1, label=f'W{b * 5 + 1}', method='滚动平销', metric='4W',
                actual=100, prediction=120, baseline=120, error=20, params=version
            ))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([
            ['small',{defaults:{tier:.5,size:.5},labels:{tier:'档位',size:'量级'}}],
            ['launch.small_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}],
            ['launch.direct_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}],
            ['steady',{defaults:{tier:.5,node:.5},labels:{tier:'档位',node:'节点'}}]
          ]),
          async calculate(r,cfg){
            if(r.stage==='small')return {'小订预测/small_orders':{prediction:cfg.scores?.small?.tier>50?100:120}};
            if(r.stage==='steady')return {'滚动平销/4W':{prediction:cfg.trend===45?100:120}};
            return {'进度法/gross':{prediction:cfg.scores?.['launch.small_progress']?.tier>50?100:120}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        page = self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))
        page.select_option('#brand', '智界')
        # Save small-stage B via search.
        page.locator('[data-stage="small"]').click()
        page.locator('[data-optimize]').click()
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').click()
        # Save launch-stage B (small_progress only), then reopen suite to verify overlap preview.
        page.locator('[data-stage="launch"]').click()
        page.locator('[data-optimize]').click()
        self.open_search_advanced(page)
        page.select_option('#search-group', 'launch.small_progress')
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').click()
        page.locator('[data-config="1"]').click()
        self.open_search_advanced(page)
        page.select_option('#search-group', 'suite')
        slot_text = page.locator('.search-slot-status').inner_text()
        self.assertIn('方案 B 已有', slot_text)
        self.assertIn('将覆盖', slot_text)
        self.assertIn('小转大进度', slot_text)
        self.assertIn('将新增', slot_text)
        self.assertIn('直接大定进度', slot_text)
        # Export full-stage bundle CSV combining small + launch + steady.
        with page.expect_download() as download:
            page.locator('#search-weights [data-export-suite="1"]').click()
        with download.value.path().open(encoding='utf-8-sig', newline='') as file:
            exported = list(csv.DictReader(file))
        self.assertEqual({r['阶段'] for r in exported}, {'小订', '首销', '平销'})
        self.assertTrue(any(r['阶段'] == '小订' and r['是否改动'] == '是' for r in exported))
        self.assertTrue(any(r['阶段'] == '首销' and r['是否改动'] == '是' for r in exported))
        self.assertTrue(any(r['阶段'] == '平销' and r['是否改动'] == '否' for r in exported))

    def test_manual_sample_selection_updates_train_validation_and_runs_trial(self):
        import json
        import report
        import study

        version = study.version()
        rows = []
        for month in range(1, 9):
            start = f'2025-{month:02d}'
            settled = '2025-06-15' if month == 5 else f'{start}-20'
            rows.append(dict(
                id=str(month), stage='launch', model=f'智界车{month}', activity=f'活动{month}',
                brand='智界', start=start+'-01', end=start+'-20', cutoff=start+'-03', asOf=start+'-04',
                settled=settled, day=3, label='D3 收盘', method='进度法', metric='gross',
                actual=100, prediction=120, baseline=120, error=20, params=version
            ))
        rows.append(dict(
            id='pend', stage='launch', model='待结算车', activity='act-pend', brand='智界',
            start='2025-09-01', end='2025-09-20', cutoff='2025-09-03', asOf='2025-09-04',
            settled='2025-09-20', day=3, label='D3 收盘', method='进度法', metric='gross',
            actual=None, prediction=120, baseline=120, error=None, pending=True, params=version
        ))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([['launch.small_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}]]),
          async calculate(r,cfg){
            return {'进度法/gross':{prediction:cfg.scores?.['launch.small_progress']?.tier>50?100:120}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        page = self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))
        page.select_option('#brand', '智界')
        page.locator('[data-optimize]').click()
        manifest = page.locator('[data-sample-manifest]')
        if not manifest.evaluate('el=>el.open'):
            manifest.locator('summary').click()
        # Pending car has no role dropdown (read-only excluded).
        self.assertEqual(page.locator('[data-sample-role="act-pend"]').count(), 0)
        # Exclude 活动1, include overlapping 活动5 into train, move 活动6 to validation check.
        page.select_option('[data-sample-role="活动1"]', 'exclude')
        self.assertTrue(manifest.evaluate('el=>el.open'))
        self.assertIn('手动选样', manifest.locator('summary').inner_text())
        self.assertEqual(page.locator('[data-sample-reset]').count(), 1)
        page.select_option('[data-sample-role="活动5"]', 'train')
        self.assertIn('时间重叠', page.locator('#search-summary').inner_text())
        # Auto split had train=4 (活动1..4), val=3 (活动6..8); now train=4 (活动2,3,4,5), val=3 (活动6,7,8).
        self.assertIn('按所选样本试算', page.locator('#search-run').inner_text())
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.open_search_tab(page, 'details')
        self.assertIn('手动选样试算', page.locator('#search-progress').inner_text())
        self.assertEqual(page.locator('.search-evidence tbody tr').count(), 7)
        for width in (1440, 390):
            page.set_viewport_size(dict(width=width, height=860))
            self.assertTrue(page.locator('#parameters .drawer-content').evaluate('e=>e.scrollWidth<=e.clientWidth+1'))
        # Reset restores automatic split cleanly.
        page.locator('[data-sample-reset]').click()
        self.assertNotIn('手动选样', manifest.locator('summary').inner_text())
        self.assertEqual(page.locator('[data-sample-reset]').count(), 0)

    def test_optimal_reference_cars_spotlight_is_immediately_visible_without_expanding(self):
        import json
        import report
        import study

        page = self.search_page(reverse=True)
        page.locator('[data-optimize]').click()
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        # Without clicking ANY <details>, the spotlight card must be visible and clear.
        spot = page.locator('[data-ref-spotlight]')
        self.assertTrue(spot.is_visible())
        text = spot.inner_text()
        self.assertIn('最优参考车型', text)
        self.assertIn('高频最优参考', text)
        self.assertIn('乙 / 甲', text)
        self.assertIn('命中优选', text)
        for width in (1440, 390):
            page.set_viewport_size(dict(width=width, height=860))
            self.assertTrue(page.locator('#parameters .drawer-content').evaluate('e=>e.scrollWidth<=e.clientWidth+1'))

        # Direct weight search also displays spotlight card and unchanged car names in evidence.
        version = study.version()
        rows = []
        for month in range(1, 9):
            start = f'2025-{month:02d}'
            rows.append(dict(
                id=str(month), stage='launch', model=f'车{month}', activity=f'活动{month}',
                brand='智界', start=start+'-01', end=start+'-20', cutoff=start+'-03', asOf=start+'-04',
                settled=start+'-20', day=3, label='D3 收盘', method='进度法', metric='gross',
                actual=100, prediction=120, baseline=120, error=20, params=version,
                referenceKey='[["老参考A","老参考B"]]'
            ))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([['launch.small_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}]]),
          async calculate(r,cfg){
            const tier=cfg.scores?.['launch.small_progress']?.tier;
            const changed=tier>50 && +r.id<=6;
            return {'进度法/gross':{prediction:tier>50?100:120,
              referenceKey:changed?'[["新优选车","老参考B"]]':r.referenceKey}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        dpage = self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))
        dpage.locator('[data-optimize]').click()
        dpage.locator('#search-run').click()
        dpage.locator('#search-use:enabled').wait_for()
        dspot = dpage.locator('[data-ref-spotlight]')
        self.assertTrue(dspot.is_visible())
        dtext = dspot.inner_text()
        self.assertIn('最优参考车型', dtext)
        self.assertIn('新优选车', dtext)
        self.assertIn('老参考A', dtext)
        self.open_search_tab(dpage, 'details')
        dpage.locator('.search-evidence summary').click()
        self.assertIn('未换车 · 老参考A、老参考B', dpage.locator('.search-evidence').inner_text())

    def test_reference_cars_visible_in_overview_impact_cards_and_live_editor(self):
        import json
        import report
        import study

        version = study.version()
        rows = []
        for month in range(1, 5):
            start = f'2025-{month:02d}'
            rows.append(dict(
                id=str(month), stage='launch', model=f'车{month}', activity=f'活动{month}',
                brand='智界', start=start+'-01', end=start+'-20', cutoff=start+'-03', asOf=start+'-04',
                settled=start+'-20', day=3, label='D3 收盘', method='进度法', metric='gross',
                actual=100, prediction=120, baseline=120, error=20, params=version,
                referenceKey='[["老参考A","老参考B"]]'
            ))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([['launch.small_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}]]),
          async calculate(r,cfg){
            const tier=cfg.scores?.['launch.small_progress']?.tier;
            const swapped=tier>50;
            return {'进度法/gross':{prediction:swapped?100:120,
              referenceKey:swapped?'[["新参考X","老参考B"]]':r.referenceKey}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        page = self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))
        # Open + 新建方案 B (manual editor): live reference preview shows A immediately.
        page.locator('.add-plan').click()
        live = page.locator('[data-drawer-refs]')
        live.wait_for(state='visible')
        self.assertIn('老参考A、老参考B', live.inner_text())
        # Edit weight without submitting -> live preview updates with new reference car & 已换车 badge.
        page.fill('input[name="launch.small_progress/tier"]', '70')
        page.wait_for_function("()=>document.querySelector('[data-drawer-refs]')?.innerText.includes('新参考X')")
        self.assertIn('已换车', live.inner_text())
        for width in (1440, 390):
            page.set_viewport_size(dict(width=width, height=860))
            self.assertTrue(page.locator('#parameters .drawer-content').evaluate('e=>e.scrollWidth<=e.clientWidth+1'))
        page.locator('[value="quick"]').click()
        page.wait_for_function("()=>document.querySelector('[data-job]')?.innerText.includes('完成')")
        # Overview plan B card shows swapped count.
        self.assertIn('较 A 换参考车', page.locator('[data-plan="1"]').inner_text())
        # Overview impact table includes 参考车型 column with old & new reference names.
        page.locator('[data-view="overview"]').click()
        self.assertIn('参考车型', page.locator('.impacts thead').inner_text())
        impacts_text = page.locator('.impacts tbody').inner_text()
        self.assertIn('新参考X', impacts_text)
        self.assertIn('已换车', impacts_text)
        self.assertIn('原 A：老参考A、老参考B', impacts_text)
        # Matrix tooltip contains active plan B reference car.
        page.locator('[data-view="matrix"]').click()
        title = page.locator('.matrix .heat:not(.overall)').first.get_attribute('title')
        self.assertIn('参考车 新参考X', title)

    def test_simplified_workbench_sticky_preview_sliders_and_search_tabs(self):
        import json
        import report
        import study

        version = study.version()
        rows = []
        for month in range(1, 9):
            start = f'2025-{month:02d}'
            rows.append(dict(
                id=str(month), stage='launch', model=f'车{month}', activity=f'活动{month}',
                brand='智界', start=start+'-01', end=start+'-20', cutoff=start+'-03', asOf=start+'-04',
                settled=start+'-20', day=3, label='D3 收盘', method='进度法', metric='gross',
                actual=100, prediction=120, baseline=120, error=20, params=version,
                referenceKey='[["老参考A","老参考B"]]'
            ))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([
            ['launch.small_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}],
            ['launch.lock',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}]
          ]),
          async calculate(r,cfg){
            const tier=cfg.scores?.['launch.small_progress']?.tier;
            const swapped=tier>60;
            return {'进度法/gross':{prediction:swapped?100:120,
              referenceKey:swapped?'[["新优选车X","老参考B"]]':r.referenceKey}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        page = self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))
        # Top toolbar has NO dropdown menu; all key entries are 1-click visible.
        self.assertEqual(page.locator('details[data-action-menu]').count(), 0)
        self.assertTrue(page.locator('[data-compare]').is_visible())
        self.assertTrue(page.locator('[data-optimize]').is_visible())
        self.assertTrue(page.locator('.add-plan').is_visible())
        # Filter bar places 品牌 first.
        self.assertEqual(page.locator('#filters label:not([hidden]) select').first.get_attribute('id'), 'brand')
        # Manual editor: sticky preview sits outside .drawer-content, shows actual & accuracy diff,
        # inactive group is collapsed in other-params, and modified group has a reset button.
        page.locator('.add-plan').click()
        self.assertTrue(page.evaluate("""()=>{
          const ref=document.querySelector('[data-drawer-refs]');
          const content=document.querySelector('#parameters .drawer-content');
          return ref && content && !content.contains(ref);
        }"""))
        self.assertFalse(page.locator('details[data-other-params]').evaluate('el=>el.open'))
        # Dragging/updating weight slider syncs number input, share %, live preview, actual/acc diff & reset button.
        slider = page.locator('[data-group="launch.small_progress"] .weight-slider').first
        slider.fill('80')
        slider.dispatch_event('input')
        self.assertEqual(page.locator('input[name="launch.small_progress/tier"]').input_value(), '80')
        self.assertIn('61.5%', page.locator('[data-group="launch.small_progress"] .weight-share').first.inner_text())
        page.wait_for_function("()=>document.querySelector('[data-drawer-refs]')?.innerText.includes('新优选车X')")
        live_text = page.locator('[data-drawer-refs]').inner_text()
        self.assertIn('实绩', live_text)
        self.assertIn('准确率', live_text)
        self.assertIn('pp', live_text)
        reset_btn = page.locator('[data-reset-group="launch.small_progress"]')
        self.assertTrue(reset_btn.is_visible())
        reset_btn.click()
        self.assertEqual(page.locator('input[name="launch.small_progress/tier"]').input_value(), '50')
        page.locator('#parameters [data-dismiss]').click()
        # Historical search: stage progress pills & sample manifest open by default; 4 result tabs + non-clipping 3-col ref table after run.
        page.locator('[data-optimize]').click()
        self.assertTrue(page.locator('.search-stage-pack').is_visible())
        self.assertTrue(page.locator('[data-sample-manifest]').evaluate('el=>el.open'))
        self.assertFalse(page.locator('details[data-search-advanced]').evaluate('el=>el.open'))
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').wait_for()
        self.assertEqual(page.locator('[data-search-tab]').count(), 4)
        self.assertTrue(page.locator('[data-ref-spotlight]').is_visible())
        self.assertTrue(page.locator('.ref-spotlight-table').evaluate('e=>e.scrollWidth<=e.clientWidth+2'))
        # Primary CTA shifts from 重新寻优 to 存为方案 B once savable.
        self.assertTrue(page.locator('#search-use').evaluate("e=>e.classList.contains('main')"))
        self.assertFalse(page.locator('#search-run').evaluate("e=>e.classList.contains('main')"))
        for width in (1440, 390):
            page.set_viewport_size(dict(width=width, height=860))
            self.assertTrue(page.locator('#parameters .drawer-content').evaluate('e=>e.scrollWidth<=e.clientWidth+1'))
            self.assertTrue(page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'))
        # Commit Plan B -> verify direct plan action bar, add-C slot, and one-click remove B.
        page.set_viewport_size(dict(width=1440, height=860))
        page.locator('#search-use').click()
        page.wait_for_selector('.plan-action-bar')
        bar_text = page.locator('.plan-action-bar').inner_text()
        self.assertIn('全阶段权重', bar_text)
        self.assertIn('快速试算', bar_text)
        self.assertIn('完整回测', bar_text)
        self.assertIn('移除 B', bar_text)
        self.assertTrue(page.locator('.plan-add-slot').is_visible())
        page.once('dialog', lambda d: d.accept())
        page.locator('[data-clear-plan="1"]').click()
        self.assertEqual(page.locator('[data-plan="1"]').count(), 0)
        self.assertEqual(page.locator('.plan-action-bar').count(), 0)

    def test_search_vs_detail_separation_and_bidirectional_cutoff_linkage(self):
        import json
        import report
        import study

        version = study.version()
        rows = []
        for month in range(1, 9):
            start = f'2025-{month:02d}'
            brand = '智界' if month <= 5 else '问界'
            for day in (1, 3, 7):
                rows.append(dict(
                    id=f'{month}-{day}', stage='launch', model=f'车{month}', activity=f'活动{month}',
                    brand=brand, start=start+'-01', end=start+'-20', cutoff=start+f'-0{day}', asOf=start+f'-0{day+1}',
                    settled=start+'-20', day=day, label=f'D{day} 收盘', method='进度法', metric='gross',
                    actual=100, prediction=120, baseline=120, error=20, params=version,
                    referenceKey='[["老参考A"]]'
                ))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([['launch.small_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}]]),
          async calculate(r,cfg){
            const swapped=cfg.scores?.['launch.small_progress']?.tier>50;
            return {'进度法/gross':{prediction:swapped?100:120,referenceKey:swapped?'[["新优选车"]]':r.referenceKey}};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        page = self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))
        # 1) Default landing tab is 品牌 × 年度, order is macro -> micro.
        self.assertEqual(page.locator('.views button').evaluate_all("els=>els.map(e=>e.dataset.view)"),
                         ['annual', 'overview', 'matrix', 'ledger'])
        self.assertTrue(page.locator('.annual .fleet-table').is_visible())
        # Clicking a brand cell drills down into 车型影响 and syncs #brand.
        page.locator('.fleet-table tbody tr').filter(has_text='智界').locator('button').first.click()
        self.assertEqual(page.locator('#brand').input_value(), '智界')
        self.assertTrue(page.locator('.impacts').is_visible())
        page.select_option('#brand', '')
        # 2) Matrix column header click syncs top chart, scope label, sync badge, and 全时点整体 jump target.
        page.locator('[data-view=matrix]').click()
        page.locator('th.col-switch[data-col="D7 收盘"]').click()
        self.assertIn('D7 收盘', page.locator('.scope-label').inner_text())
        self.assertIn('D7 收盘', page.locator('.sync-badge').inner_text())
        page.locator('.matrix .heat.overall').first.click()
        self.assertIn('D7 收盘', page.locator('.single-kpi-card.actual').text_content())
        page.locator('[data-view=back]').click()
        # Clicking concrete matrix cell D1 收盘 -> single opens on D1 -> back keeps D1 synced!
        page.locator('.matrix tbody td[data-col="D1 收盘"] button.heat').first.click()
        self.assertIn('D1 收盘', page.locator('.single-kpi-card.actual').text_content())
        page.locator('[data-view=back]').click()
        self.assertIn('D1 收盘', page.locator('.scope-label').inner_text())
        self.assertIn('D1 收盘', page.locator('.sync-badge').inner_text())
        # 3) Search Detail B vs New Historical Search are completely distinct drawers.
        page.locator('[data-optimize]').click()
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').click()
        page.locator('[data-config="1"]').click()
        self.assertIn('方案 B 寻优详情', page.locator('#editTitle').inner_text())
        self.assertGreater(page.locator('.search-check').count(), 0)
        page.locator('#parameters [data-dismiss]').click()
        page.locator('[data-optimize]').click()
        self.assertIn('新建历史寻优', page.locator('#editTitle').inner_text())
        self.assertEqual(page.locator('.search-check').count(), 0)
        self.assertTrue(page.locator('[data-sample-manifest]').evaluate('el=>el.open'))
        # 4) Verify no horizontal overflow on desktop & narrow mobile.
        page.locator('#parameters [data-dismiss]').click()
        for width in (1440, 390):
            page.set_viewport_size(dict(width=width, height=860))
            self.assertTrue(page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'))

    def test_single_model_homepage_reference_sync_inline_detail_and_stage_jump(self):
        import json
        import report
        import study

        version = study.version()
        rows = []
        for month in range(1, 9):
            start = f'2025-{month:02d}'
            brand = '智界' if month <= 5 else '问界'
            rows.append(dict(
                id=f'sm-{month}', stage='small', model=f'车{month}', activity=f'sm-{month}',
                brand=brand, start=start+'-01', end=start+'-10', cutoff=start+'-03', asOf=start+'-04',
                settled=start+'-10', day=3, label='D3 收盘', method='小订预测', metric='small_orders',
                actual=100, prediction=110, baseline=110, error=10, params=version
            ))
            for day in (1, 3, 7):
                ref_a = json.dumps([[f'A小转大主_D{day}', f'A小转大辅_D{day}'],
                                    [f'A直定主_D{day}', f'A直定辅_D{day}']], ensure_ascii=False)
                rows.append(dict(
                    id=f'la-{month}-{day}', stage='launch', model=f'车{month}', activity=f'la-{month}',
                    brand=brand, start=start+'-01', end=start+'-20', cutoff=start+f'-0{day}', asOf=start+f'-0{day+1}',
                    settled=start+'-20', day=day, label=f'D{day} 收盘', method='进度法', metric='gross',
                    actual=100, prediction=120, baseline=120, error=20, params=version, referenceKey=ref_a
                ))
        data = dict(stages=report.STAGE, metrics=report.METRIC, rows=rows, archived=[], summary=[],
                    inputs=dict(key='test', points={r['cutoff']: 1 for r in rows}))
        mock = """<script>
        ComparisonReplay.create=()=>({
          schemas:new Map([
            ['small',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}],
            ['launch.small_progress',{defaults:{tier:.5,price:.5},labels:{tier:'档位',price:'价格'}}]
          ]),
          async calculate(r,cfg){
            if(r.stage==='small')return {'小订预测/small_orders':{prediction:105}};
            const swapped=cfg.scores?.['launch.small_progress']?.tier>50;
            const refB=JSON.stringify([[`B小转大主_D${r.day}`,`B小转大辅_D${r.day}`],[`A直定主_D${r.day}`,`A直定辅_D${r.day}`]]);
            return {'进度法/gross':{
              prediction:swapped?100:120,
              referenceKey:swapped?refB:r.referenceKey
            }};
          }
        });
        </script>"""
        marker = '<script>const engineVersion='
        page = self.page(report.render_view('测试', '', json.dumps(data)).replace(marker, mock + marker))
        # Step 1: Selecting a brand auto-advances from 品牌 × 年度 -> 车型影响.
        page.select_option('#brand', '智界')
        self.assertTrue(page.locator('.impacts').is_visible())
        # Step 2: Create Plan B via search (D3), then drill into a single model 车5.
        page.locator('[data-optimize]').click()
        page.locator('#search-run').click()
        page.locator('#search-use:enabled').click()
        page.wait_for_function("()=>document.querySelector('[data-plan=\"1\"]')!==null")
        # 智界's latest car 车5 is in the holdout validation set (so it stays visible under 仅留出验证).
        page.select_option('#model', '车5')
        # Single-model mode stays on homepage, switches tabs to [本车详情, 车型 × 时点, 回放明细],
        # hides redundant .single-kpi-grid and .cutoff-row, and shows per-task 主/辅 reference cars on top cards!
        self.assertEqual(page.locator('.views button').evaluate_all("els=>els.map(e=>e.dataset.view)"),
                         ['car', 'matrix', 'ledger'])
        self.assertEqual(page.locator('.single-kpi-grid').count(), 0)
        self.assertEqual(page.locator('.cutoff-row').count(), 0)
        plan_a_text = page.locator('[data-plan="0"]').inner_text()
        for expected in ('小转大', '直接大定', '主', '辅', 'A小转大主_D3', 'A小转大辅_D3', 'A直定主_D3', 'A直定辅_D3'):
            self.assertIn(expected, plan_a_text)
        page.wait_for_function("()=>document.querySelector('[data-plan=\"1\"]')?.innerText.includes('B小转大主_D3')")
        plan_b_text = page.locator('[data-plan="1"]').inner_text()
        for expected in ('小转大', 'B小转大主_D3', 'B小转大辅_D3', '已换车', '直接大定', 'A直定主_D3', '同 A'):
            self.assertIn(expected, plan_b_text)
        self.assertGreater(page.locator('[data-plan="1"] .plan-ref-car.changed').count(), 0)
        self.assertIn('B小转大主_D3', page.locator('#plan-refs').inner_text())
        # Clicking D7 on the top line chart updates BOTH top Plan A/B reference cards AND bottom #plan-refs!
        page.locator('.fleet-plot button').filter(has_text='D7').click()
        page.wait_for_function("()=>document.querySelector('[data-plan=\"0\"]')?.innerText.includes('A小转大主_D7')")
        page.wait_for_function("()=>document.querySelector('[data-plan=\"1\"]')?.innerText.includes('B小转大主_D7')")
        self.assertIn('A直定辅_D7', page.locator('[data-plan="0"]').inner_text())
        self.assertIn('B小转大辅_D7', page.locator('[data-plan="1"]').inner_text())
        self.assertIn('A直定主_D7', page.locator('[data-plan="1"]').inner_text())
        self.assertIn('A小转大主_D7', page.locator('#plan-refs').inner_text())
        self.assertIn('B小转大主_D7', page.locator('#plan-refs').inner_text())
        # Clear single-model pill returns to multi-car 车型影响; multi-car Plan B card names swapped car(s).
        page.locator('[data-clear-model]').click()
        self.assertEqual(page.locator('#model').input_value(), '')
        self.assertTrue(page.locator('.impacts').is_visible())
        multi_b = page.locator('[data-plan="1"]').inner_text()
        self.assertIn('较 A 换参考车', multi_b)
        self.assertIn('车5', multi_b)
        # Clicking clickable blue car name in 车型 × 时点 opens single car analysis.
        page.locator('[data-view=matrix]').click()
        page.locator('th.car-link').first.click()
        self.assertTrue(page.locator('body.section-single').is_visible())
        page.locator('[data-view=back]').click()
        # Clicking 小订 pill inside 历史寻优 jumps stage cleanly to 小订 and reopens search.
        page.locator('[data-optimize]').click()
        page.locator('.search-stage-pack [data-jump-stage="small"]').click()
        page.wait_for_function("()=>document.querySelector('#stage')?.value==='small' && document.querySelector('#parameters')?.open")
        self.assertIn('小订', page.locator('#search-scope, .search-scope').inner_text())
        page.locator('#parameters [data-dismiss]').click()
        for width in (1440, 390):
            page.set_viewport_size(dict(width=width, height=860))
            self.assertTrue(page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'))

