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
        self.addCleanup(page.context.close)
        page.route('**/*', lambda route: route.fulfill(content_type='text/html; charset=utf-8', body=html))
        page.goto('http://report.invalid/')
        return page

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

    def test_rules_compare_same_launch_samples_and_show_terminal_locks(self):
        page = self.page("""<select id="stage"><option>launch</option></select>
            <main id="results"></main><dialog id="parameters"></dialog>""")
        page.add_script_tag(content=(ROOT / 'comparison.js').read_text(encoding='utf-8'))
        page.evaluate("""()=>{
          const rows=[3,4].map(day=>({id:String(day),activity:'v',stage:'launch',metric:'lock',
            model:'v',day,method:'参数法',label:'D'+day+' 收盘',prediction:120,baseline:120,
            referenceKey:'A',actual:100,asOf:'2026-01-0'+(day+1)}));
          window.ComparisonReplay={
            pointKey:r=>r.id,metricKey:r=>'q',dateKey:r=>r.id,
            create:()=>({schemas:new Map(),async calculate(row,cfg){
              this.schemas.set('launch.lock',{defaults:{tier:1},labels:{tier:'车型'}});
              return {q:{prediction:cfg.scoring==='previousLaunch'?110:cfg.scoring==='fixedEarly'?100:120,
                referenceKey:cfg.scoring==='previousLaunch'?row.id:'A',series:[]}};
            }})
          };
          const el=id=>document.getElementById(id);
          const data={inputs:{key:'abc',points:{3:1,4:1}},stages:{launch:'首销'},metrics:{lock:'首销期锁单'}};
          const render=()=>{
            lab.choose(rows,[{label:'D4 收盘'}],r=>({row:r}),[rows[1]],['参数法']);
            el('results').innerHTML=lab.toolbar()+'<div id="single"></div>';
            lab.after();
          };
          const lab=ComparisonLab.create({data,rows,el,escape:String,num:String,pct:n=>n+'%',delta:String,
            accuracy:()=>0,render,partial:()=>{}});
          render();
        }""")
        page.locator('[data-compare]').click()
        page.wait_for_function("""()=>document.querySelectorAll('.job').length===2&&
          [...document.querySelectorAll('.job')].every(n=>n.innerText.includes('完成'))""")
        self.assertEqual(page.locator('[data-common]').get_attribute('aria-pressed'), 'true')
        self.assertIn('WAPE 10%', page.locator('[data-plan="1"]').inner_text())
        self.assertIn('较前日换车 100%', page.locator('[data-plan="1"]').inner_text())
        self.assertIn('较前日换车 0%', page.locator('[data-plan="2"]').inner_text())
        self.assertEqual(page.locator('.terminal-lock b').all_text_contents(), ['100','120','110','100'])
        page.locator('.comparison-tools [data-config]').click()
        self.assertEqual(page.locator('[name=scoring]').input_value(), 'fixedEarly')
        self.assertEqual(page.locator('[data-group="launch.lock"]').count(), 1)
        page.select_option('[name=scoring]', 'previousLaunch')
        self.assertFalse(page.locator('[data-group="launch.lock"]').is_visible())
        page.select_option('[name=scoring]', 'fixedEarly')
        self.assertTrue(page.locator('[data-group="launch.lock"]').is_visible())
        page.locator('[data-default]').click()
        self.assertEqual(page.locator('[name=scoring]').input_value(), 'current')
        page.locator('[data-dismiss]').click()
        self.assertEqual(page.locator('[data-compare]').count(), 0)

    def test_mismatch_first_and_single_car_preview_keeps_completed_plan(self):
        page = self.page("""
            <select id="stage"><option>steady</option></select><main id="results"></main>
            <dialog id="parameters"></dialog>""")
        page.add_script_tag(content=(ROOT / 'comparison.js').read_text(encoding='utf-8'))
        # Only the expensive replay engine is stubbed. Initialization requires
        # executing it even when every point has a precomputed baseline.
        page.evaluate("""()=>{
          const rows=[0,1,2,3].map(i=>({id:String(i),activity:'v'+i,stage:'steady',metric:'4W',
              model:'v'+i,week:1,method:'m',label:'W1',prediction:100,baseline:i?100:99,
              mismatch:i===0,actual:100,check:'异常',asOf:'2026-01-01'}));
          window.ComparisonReplay={
            pointKey:r=>r.id,metricKey:r=>'q',dateKey:r=>r.id,
            create:()=>({schemas:new Map(),async calculate(row,cfg){
              this.schemas.set('steady',{defaults:{tier:1},labels:{tier:'车型'}});
              return {q:{prediction:cfg.trend??100,series:[]}};
            }})
          };
          const el=id=>document.getElementById(id);
          const data={inputs:{points:rows.map(()=>({targets:[0]}))},stages:{steady:'平销'},metrics:{}};
          const render=()=>{
            lab.choose(rows,[{label:'W1'}],r=>({row:r}),rows,['m']);
            el('results').innerHTML=lab.toolbar()+'<button class="heat" data-entry="1" data-column="W1">v1</button><div id="single"></div>';
            lab.after();
          };
          const lab=ComparisonLab.create({data,rows,el,escape:String,num:String,pct:String,delta:String,
            accuracy:()=>0,render,partial:()=>{}});
          render();
        }""")
        page.locator('.add-plan[data-config="1"]').click()
        trend = page.locator('input[name=trend]')
        trend.fill('80')
        page.locator('[value=quick]').click()
        page.wait_for_function("()=>document.querySelector('[data-job]')?.innerText.includes('完成')")
        page.locator('.heat').click()
        card = page.locator('[data-plan="1"]')
        before = card.inner_text()
        self.assertIn('可比 3/4', before)
        page.locator('.comparison-tools [data-config]').click()
        trend.fill('65')
        page.locator('[data-trial="2"]').click()
        trend.fill('50')
        page.locator('[value=single]').click()
        page.wait_for_function("()=>document.querySelector('#plan-table')?.innerText.includes('50')")
        self.assertEqual(card.inner_text(), before)
        self.assertEqual(page.locator('[data-plan="2"]').count(), 0)
        page.locator('.comparison-tools [data-config]').click()
        self.assertEqual(trend.input_value(), '65')
