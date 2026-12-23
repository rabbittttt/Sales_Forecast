// Default: check the generated static report. --portal-fixture: run the isolated CI scenario.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE ||
  path.resolve(__dirname, '../../../.test_runtime/node_modules/playwright'));
const {startFixture} = require('./start_forecast_fixture.cjs');

async function openPortal(browser, origin, errors) {
  const context = await browser.newContext({
    viewport: {width: 1440, height: 900}, timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  page.on('pageerror', e => {errors.push(e.message); console.error(e.stack);});
  await page.route(origin + '/portal/', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><meta name="viewport" content="width=device-width"><style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style><div id="frame-container"><iframe data-app="forecast" title="销量预测" src="/forecast/?forecastStage=launch&forecastView=result"></iframe></div>',
  }));
  await page.goto(origin + '/portal/');
  const frame = page.frames().find(f => f.url().startsWith(origin + '/forecast/'));
  assert(frame, 'Expected the forecast page in the portal iframe.');
  await frame.locator('[data-forecast-nav="launch"][aria-current="page"]').waitFor();
  await frame.locator('[data-forecast-import="launch"] [data-forecast-import-status][data-state=success]').waitFor({state:'attached'});
  return {context, page, frame};
}

function reportFixture() {
  // Use the actual report template with isolated inputs, including legacy rows.
  const {execFileSync}=require('node:child_process');
  const sharedPython=require('./shared_python.cjs');
  const rows=[];
  const date=day=>new Date(Date.UTC(2026,10,12+day)).toISOString().slice(0,10);
  function point(day,method,actual,prediction,pending=false,activity='A',length=42) {
    rows.push({stage:'launch',metric:'gross',model:'测试车型 '+activity,activity,id:String(rows.length+1),
      day,label:'D'+day+' 收盘',start:date(1),end:date(length),cutoff:date(day),source:'现有汇总回算',method,actual,prediction,pending,
      error:actual==null||prediction==null?null:prediction-actual,similar:[],steps:[],signals:[]});
  }
  point(1,'进度法',100,120);
  point(1,'参数法',100,90);
  point(1,'择优规则',100,90);
  point(1,'典型进度',100,100);
  point(2,'进度法',0,5);
  point(3,'参数法',null,10);
  point(7,'进度法',100,null);
  point(10,'进度法',null,15,true);
  point(11,'参数法',100,250);
  for(const day of [5,14,21,28,32,35,38,39,41])point(day,'进度法',100,100+day);
  for(const day of [3,6,12,23,34,41,42,44])point(day,'进度法',100,100-day,false,'B',45);
  for(const day of [1,4,6])point(day,'进度法',100,100,false,'C',7);
  for(const day of [1,7,14,21,28,35,42,49,56,63,66,69])point(day,'进度法',100,100,false,'D',70);
  return execFileSync(sharedPython(process.env.FORECAST_TEST_PYTHON),['-B','-X','utf8','-c',
    "import sys,report;print(report.render_view('REVISION','',sys.stdin.read()))"],{
      cwd:path.resolve(__dirname,'../../backtest'),windowsHide:true,encoding:'utf8',
      input:JSON.stringify({stages:{launch:'首销'},metrics:{gross:'总大定'},rows,summary:[],archived:[]})
    });
}

async function checkResearchNav({page,frame},origin) {
  // Keep the browser test isolated from the developer's actual report and history.
  const report=reportFixture();
  let revision='initial', building=false;
  await page.route(origin + '/forecast/api/backtest', route => {
    if(route.request().method()==='POST'){
      assert.equal(route.request().headers()['x-forecast-report'],'refresh');
      building=true;
    }
    return route.fulfill({json:{revision,state:building?'building':'ready',progress:'1/2',
      generated_at:'2026-11-14T02:03:04',cutoff:'2026-11-13'}});
  });
  await page.route(origin + '/forecast/backtest/**', route => {
    return route.fulfill({contentType:'text/html; charset=utf-8',body:report.replace('REVISION',revision)});
  });
  const tab = mode => frame.locator('[data-workspace-view="' + mode + '"]');
  const embedded = frame.frameLocator('#forecastStudyFrame');
  const before = await frame.locator('#subjectSelect').inputValue();
  const section = view => frame.locator('[data-research-view="'+view+'"]');
  assert.deepEqual(await frame.locator('.forecast-main-nav > button').allTextContents(),['销量预测','预测研究']);
  assert.deepEqual(await frame.locator('[data-research-view]').allTextContents(),['单车方案对比','整体回测','逐活动明细']);
  assert.equal(await frame.locator('#forecastSandboxActions a').count(),0);
  for (const width of [390,1440]) {
    await page.setViewportSize({width,height:900});
    const nav = frame.locator('.forecast-main-nav');
    assert(!await section('single').isVisible());
    assert(!await section('overview').isVisible());
    assert(!await section('ledger').isVisible());
    await tab('research').click();
    assert.equal(await nav.locator('.brand-mark').count(),0);
    if (width === 1440 && await frame.evaluate(() => document.documentElement.classList.contains('planhub-embedded'))) {
      const navBox = await nav.boundingBox();
      assert(navBox && Math.abs(navBox.height - 121) <= 1, 'embedded research nav must stay at 121px, got ' + navBox?.height);
    }
    {
      const control=section('single');
      await embedded.locator('#single').filter({hasText:'单车方案对比'}).waitFor();
      assert.equal(await section('single').getAttribute('aria-pressed'),'true');
      assert(!await embedded.locator('.heat-wrap').isVisible());
      const tools=frame.locator('.forecast-report-tools');
      await tools.getByText('数据截止 2026-11-13').waitFor();
      assert(await tools.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      if(width===390){
        await tools.getByRole('button',{name:'更新报告'}).click();
        await tools.getByText('更新中 1/2').waitFor();
        assert.equal(await embedded.locator('.report-meta').textContent(),'initial');
        revision='updated';
        building=false;
        await embedded.locator('.report-meta').filter({hasText:'updated'}).waitFor();
      }
      await section('overview').click();
      await frame.locator('[data-research-view="overview"][aria-pressed="true"]').waitFor();
      await embedded.locator('.heat-wrap').waitFor({state:'visible'});
      {
        const cells=embedded.locator('.matrix .heat');
        assert.deepEqual(await embedded.locator('#method option').allTextContents(),['全部方法','进度法','参数法']);
        const axis=embedded.locator('.matrix thead');
        const mode=id=>embedded.locator('[data-timeline="'+id+'"]');
        assert.equal(await mode('key').getAttribute('aria-pressed'),'true');
        // With D4 included, the first nine key closes end at D35.
        assert.match(await axis.innerText(),/D4 收盘/);
        assert.match(await axis.innerText(),/D35 收盘/);
        assert.doesNotMatch(await axis.innerText(),/D42 收盘/);
        assert.match(await axis.innerText(),/结束前7天/);
        await embedded.locator('#windowStart').selectOption({index:1});
        assert.match(await axis.innerText(),/D42 收盘/);
        assert.match(await axis.innerText(),/D49 收盘/);
        assert.deepEqual(await embedded.locator('.matrix tbody').evaluateAll(bodies=>
          bodies.map(body=>body.querySelector('th.axis').firstChild.textContent)),['测试车型 B','测试车型 D']);
        await mode('progress').click();
        assert.deepEqual(await axis.locator('tr:first-child th:not(.axis)').allTextContents(),['10%','25%','50%','75%','90%']);
        const days=activity=>embedded.locator('.matrix tbody').filter({hasText:'测试车型 '+activity})
          .locator('.heat').evaluateAll(nodes=>nodes.map(n=>n.dataset.day));
        assert.deepEqual(await days('A'),['D5','D11','D21','D32','D38']);
        assert.deepEqual(await days('B'),['D12','D23','D34','D41']);
        assert.deepEqual(await days('C'),['D1','D4','D6']);
        assert.equal(await embedded.locator('.matrix [title="收官日不参与预测"]').count(),2);
        await embedded.locator('.matrix tbody').filter({hasText:'测试车型 B'}).locator('[data-day="D23"]').click();
        assert.match(await embedded.locator('#selected-car-bar').textContent(),/D23 收盘/);
        await frame.locator('#forecastStudyFrame').evaluate(el => { el.__sameFrameCheck = true; });
        await embedded.locator('#selected-car-bar [data-open-section="single"]').click();
        await frame.locator('[data-research-view="single"][aria-pressed="true"]').waitFor();
        assert(await embedded.locator('#single').isVisible());
        assert(!await embedded.locator('.heat-wrap').isVisible());
        assert.equal(await frame.locator('#forecastStudyFrame').evaluate(el => !!el.__sameFrameCheck),true);
        assert.match(await embedded.locator('#single h2').textContent(),/D23 收盘/);
        await embedded.locator('#single [data-entry]').click();
        assert.match(await embedded.locator('#detail h2').textContent(),/D23 收盘/);
        await embedded.locator('#detail [data-close]').click();
        await section('overview').click();
        await frame.locator('[data-research-view="overview"][aria-pressed="true"]').waitFor();
        assert(await embedded.locator('.heat-wrap').isVisible());
        if(width===390){
          const toggle=embedded.locator('#filterToggle');
          assert.equal(await toggle.getAttribute('aria-expanded'),'false');
          assert(!await embedded.locator('#filters').isVisible());
          await toggle.click();
          assert.equal(await toggle.getAttribute('aria-expanded'),'true');
        }
        await embedded.locator('#model').selectOption('测试车型 A');
        await mode('key').click();
        // D35 is also seven days before closing. Count the single prediction once.
        assert.equal(await embedded.locator('.matrix .heat[title*="D35 收盘"]').count(),2);
        assert.match(await embedded.locator('.heat-title').first().innerText(),/有效记录 8 \/ 11/);
        await mode('daily').click();
        assert.match(await axis.innerText(),/D10 收盘/);
        for(const state of ['实绩为零','未出数','待结算','缺实绩','0%'])assert((await cells.allTextContents()).includes(state));
        await embedded.locator('#point').selectOption('D2 收盘');
        assert.deepEqual(await cells.allTextContents(),['实绩为零']);
        await mode('key').click();
        assert.equal(await embedded.locator('#point').inputValue(),'');
        await embedded.locator('#point').selectOption('D1 收盘');
        assert.deepEqual(await cells.allTextContents(),['80%','90%']);
        assert(await embedded.locator('body').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await embedded.locator('[data-measure=error]').click();
        assert.deepEqual(await cells.allTextContents(),['+20','-10']);
        await embedded.locator('#point').selectOption('D2 收盘');
        assert.deepEqual(await cells.allTextContents(),['+5']);
        await embedded.locator('#point').selectOption('D1 收盘');
        await cells.first().click();
        await section('single').click();
        await embedded.locator('#single').filter({hasText:'80%'}).waitFor();
        await embedded.locator('#single [data-entry]').click();
        await embedded.locator('#detail').filter({hasText:'准确率 80%'}).waitFor();
        await embedded.locator('#detail [data-close]').click();
        await embedded.locator('#single [data-open-section="overview"]').count();
        await section('overview').click();
        await frame.locator('[data-research-view="overview"][aria-pressed="true"]').waitFor();
        await section('ledger').click();
        await frame.locator('[data-research-view="ledger"][aria-pressed="true"]').waitFor();
        const ledger=embedded.locator('#case-list');
        assert.equal(await ledger.evaluate(d=>d.open),true);
        assert(await ledger.isVisible());
        await ledger.locator('[data-entry]').first().click();
        await embedded.locator('#detail [data-close]').click();
        await section('single').click();
        await frame.locator('[data-research-view="single"][aria-pressed="true"]').waitFor();
        assert.equal(await embedded.locator('#single').count(),1);
      }
      const bounds=await control.boundingBox();
      assert(bounds.x>=0 && bounds.x+bounds.width<=width && bounds.height>=36);
      const overviewBounds=await section('overview').boundingBox();
      assert(overviewBounds && overviewBounds.x>=0 && overviewBounds.x+overviewBounds.width<=width && overviewBounds.height>=36);
      const ledgerBounds=await section('ledger').boundingBox();
      assert(ledgerBounds && ledgerBounds.x>=0 && ledgerBounds.x+ledgerBounds.width<=width && ledgerBounds.height>=36);
      assert(await nav.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      assert.equal(await tab('research').getAttribute('aria-current'),'page');
      assert.equal(await control.getAttribute('aria-pressed'),'true');
      assert(!await frame.locator('.topbar').isVisible());
      assert(!await frame.locator('.app-shell').isVisible());
      const query=new URL(await frame.locator('#forecastStudyFrame').getAttribute('src')).searchParams;
      assert.equal(query.has('study'),false);
      assert.equal(query.get('section'),'single');
    }
    assert.equal(await frame.locator('[data-weight-editor]:visible').count(),0);
    if (width === 390) {
      // The browser's own Back button still closes research on a direct visit.
      await frame.evaluate(() => history.back());
      await frame.locator('.topbar').waitFor();
      await tab('research').click();
      await embedded.locator('#single').waitFor();
    }
    // PlanHub retains the forecast iframe while visiting another application.
    const workspace = await frame.locator('.forecast-workspace').elementHandle();
    await page.evaluate(() => {
      history.pushState(null, '', '#/home');
      history.pushState(null, '', '#/app/forecast');
    });
    const portalUrl = page.url();
    await tab('forecast').click();
    await frame.locator('.topbar').waitFor();
    assert.equal(page.url(),portalUrl);
    assert(!new URL(frame.url()).searchParams.has('workspace'));
    assert(await workspace.evaluate(node => node.isConnected), 'Returning should preserve the forecast workspace');
    await workspace.dispose();
    assert.equal(await frame.locator('#forecastStudyFrame').count(),0);
    assert.equal(await frame.locator('#subjectSelect').inputValue(),before);
    assert.equal(await tab('forecast').getAttribute('aria-current'),'page');
  }
}

async function checkLayout(page, frame, {singleCampaign}) {
  const model = frame.getByRole('combobox', {name: '预测车型', exact: true});
  const parameterMenu = frame.locator('#forecastNavParameters');
  for (const width of [1440, 1280, 1024, 768, 390, 320]) {
    await page.setViewportSize({width, height: 900});
    const wide = width >= 1280;
    await frame.waitForFunction(wide => document.querySelector('#forecastNavParameters').open === wide, wide);
    assert(await model.isVisible());
    const currentDay = frame.locator('.forecast-header-status > [data-forecast-current-day]');
    assert(await currentDay.isVisible(), 'Stage status should be visible with Details closed');
    assert.equal(await frame.locator('.forecast-header-menu[open]').count(), 0);
    assert.equal(await frame.locator('[data-forecast-current-day]').count(), 1);
    assert.equal(await frame.locator('#updatedAt').isVisible(), width > 1000);
    assert.equal(await frame.locator('#grainSelect').isVisible(), false);
    const period = frame.locator('#periodSelect');
    if (singleCampaign) assert(await period.isDisabled());
    assert.equal(await period.isVisible(), !await period.isDisabled());
    const layout = await frame.evaluate(async () => {
      // The resize handler reveals the active stage on the next animation frame.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const sandbox = document.querySelector('#forecastSandboxActions');
      const lastAction = sandbox.hidden ? rect('[data-forecast-reset]') : rect('#forecastSandboxActions');
      const stages = document.querySelector('#moduleNav');
      const strip = stages.getBoundingClientRect();
      const active = rect('#moduleNav [aria-current="page"]');
      const views = document.querySelector('.forecast-target-tabs');
      return {
        viewport: innerWidth, scroll: document.documentElement.scrollWidth,
        subjectRight: rect('#subjectSelect').right, paramsLeft: rect('#forecastNavParameters').left,
        actionsAligned:sandbox.hidden ? lastAction.width > 0 :
          lastAction.left >= rect('[data-forecast-reset]').right && lastAction.top < rect('[data-forecast-reset]').bottom,
        stagesTop: rect('#moduleNav').top,
        navFits: views.scrollWidth <= views.clientWidth + 1 &&
          active.width > 0 && active.left >= strip.left - 1 && active.right <= strip.right + 1 &&
          (stages.scrollWidth <= stages.clientWidth + 1 || getComputedStyle(stages).overflowX === 'auto'),
        modelBottom: rect('#subjectSelect').bottom,
      };
    });
    assert(layout.navFits, JSON.stringify(layout));
    assert(layout.scroll <= width + 1 && layout.viewport === width, JSON.stringify(layout));
    assert(layout.subjectRight <= layout.paramsLeft + 1 && layout.modelBottom <= layout.stagesTop + 1, JSON.stringify(layout));
    assert(layout.actionsAligned, JSON.stringify(layout));

    if (!wide) await parameterMenu.locator('summary').click();
    const tier = frame.locator('[data-forecast-target="tier"]');
    // Check keyboard operation independently of the current visual design.
    const checkKeyboard = async locator => {
      await locator.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      assert(await locator.evaluate(el =>
        document.activeElement === el && el.matches(':focus-visible')),
        'Keyboard focus did not return to the picker at ' + width);
    };
    await checkKeyboard(tier);
    if (!wide) await tier.press('Escape');
    await checkKeyboard(model);
    if (singleCampaign && process.env.FORECAST_SCREENSHOTS && [1440,390].includes(width)) {
      fs.mkdirSync(process.env.FORECAST_SCREENSHOTS, {recursive:true});
      const area = await frame.locator('.module-bar').boundingBox();
      await page.screenshot({path: path.join(process.env.FORECAST_SCREENSHOTS, 'header-'+width+'.png'),
        clip: {x: 0, y: 0, width, height: Math.ceil(area.y + area.height)}});
    }
  }
  await page.setViewportSize({width: 1440, height: 900});
  for (const stage of ['small','steady','launch']) {
    await frame.locator('[data-forecast-nav="'+stage+'"]').click();
    const stagePane = frame.locator('[data-forecast-stage-pane="'+stage+'"].active');
    await stagePane.waitFor();
    const currentDay = frame.locator('.forecast-header-status > [data-forecast-current-day]');
    if (singleCampaign && stage === 'launch') {
      await frame.waitForFunction(() => /D2\b/.test(document.querySelector('[data-forecast-current-day]').textContent));
    }
    const stageStatus = await frame.locator('.forecast-workspace.forecast-v2').getAttribute('data-forecast-status-'+stage);
    assert(stageStatus);
    assert.equal(await currentDay.textContent(), stageStatus);
    for (const view of ['evidence','score','result']) {
      const tab = frame.locator('#forecastHeaderTools [data-forecast-tab="'+view+'"]');
      await tab.click();
      assert.equal(await tab.getAttribute('aria-selected'), 'true');
      if (view === 'evidence') {
        const common = frame.locator(`[data-bridge-stage="${stage}"]`);
        const controls = frame.locator(`[data-forecast-stage-pane="${stage}"] .forecast-evidence-controls`);
        const groupHead = controls.locator(':scope > .forecast-evidence-group-head:first-child');
        const modules = controls.locator(':scope > [data-forecast-region="parameters"], :scope > [data-forecast-region="common"]');
        const count = await modules.count();
        assert.equal(count, stage === 'launch' ? 2 : 1);
        assert(await groupHead.getByRole('heading', {name:'参数设置',exact:true}).isVisible());
        assert.equal((await groupHead.locator(':scope > span').innerText()).trim(), count + '个参数模块');
        const calendar = common.locator('.forecast-calendar-group');
        const weights = common.locator('.forecast-weight-group');
        const batch = weights.locator('[data-bridge-control="weights"]');
        const first = weights.locator('[data-bridge-day="0"]');
        const second = weights.locator('[data-bridge-day="1"]');
        assert(await calendar.isVisible() && await weights.isVisible());
        for (const width of [1440, 1200, 390]) {
          await page.setViewportSize({width, height:900});
          assert(await first.isVisible() && await second.isVisible());
          assert(!await batch.isVisible());
          assert(await common.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
          const headerBox = await groupHead.boundingBox();
          for (const card of await modules.all()) {
            const box = await card.boundingBox();
            assert(box.y >= headerBox.y + headerBox.height - 1, stage + ': heading precedes parameter modules');
            assert(box.x >= headerBox.x - 1 && box.x + box.width <= headerBox.x + headerBox.width + 1,
              stage + ': heading spans the parameter row');
          }
          const a = await calendar.boundingBox();
          const b = await weights.boundingBox();
          if (width >= 1200) {
            assert(Math.abs(a.y - b.y) <= 1 && b.x >= a.x + a.width, stage + ': groups should fit side by side');
          } else {
            assert(b.y >= a.y + a.height, stage + ': narrow groups should stack');
            if (stage !== 'launch') {
              const day1 = await first.boundingBox();
              const day2 = await second.boundingBox();
              assert(Math.abs(day1.y - day2.y) <= 1 && day2.x >= day1.x + day1.width, stage + ': keep day inputs paired');
            }
          }
        }
        await page.setViewportSize({width:1440, height:900});
        const disclosure = weights.locator('.forecast-weight-batch > summary');
        await first.fill('0.25');
        assert.equal(await batch.inputValue(), '0.25');
        await disclosure.click();
        await batch.fill('1,0.3,0.8');
        await batch.dispatchEvent('change');
        assert.equal(Number(await first.inputValue()), 1);
        assert.equal(Number(await second.inputValue()), 0.3);
        if (!singleCampaign && stage === 'launch') {
          // Existing drafts store the entire sequence in the batch field.
          await frame.waitForFunction(() => {
            const stored = Object.values(localStorage);
            return stored.some(text => text.includes('1,0.3,0.8'));
          });
          await page.reload();
          await first.waitFor();
          assert.equal(Number(await first.inputValue()), 1);
          assert.equal(Number(await second.inputValue()), 0.3);
          assert.equal(await batch.inputValue(), '1,0.3,0.8');
          if (!await batch.isVisible()) await disclosure.click();
        }
        await first.fill('0.4');
        assert.deepEqual((await batch.inputValue()).split(',').map(Number), [0.4,0.3,0.8]);
        await batch.locator('..').locator('.forecast-field-reset').click();
        assert.equal(await batch.inputValue(), '');
        assert.equal(await first.inputValue(), '');
        assert.equal(await second.inputValue(), '');
        await disclosure.click();
      }
      if (view === 'result') {
        const expectLaunchCharts = singleCampaign && stage === 'launch';
        const measurement = await frame.waitForFunction(({stage, expectLaunchCharts}) => {
          const pane = document.querySelector('[data-forecast-stage-pane="'+stage+'"].active');
          if (!pane) return false;
          const charts = [...pane.querySelectorAll('.forecast-result-chart-scroll')]
            .filter(node => node.getBoundingClientRect().width > 0);
          if (expectLaunchCharts && charts.length < 2) return false;
          const heights = charts.map(node =>
            node.querySelector(':scope > svg.forecast-decision-svg')?.getBoundingClientRect().height);
          return heights.every(height => height > 0) && heights;
        }, {stage, expectLaunchCharts});
        const heights = await measurement.jsonValue();
        await measurement.dispose();
        if (expectLaunchCharts) assert.equal(heights.length, 2, 'Expected both fixture launch charts');
      }
      if (view === 'score') {
        const scores = stagePane.locator('.forecast-score-page:visible');
        await scores.first().waitFor();
        for (const score of await scores.all()) {
          assert.equal(await score.locator('.forecast-score-summary,.forecast-score-hero').count(), 0);
          assert(await score.locator(':scope > :first-child').evaluate(el =>
            el.matches('.forecast-score-detail')));
        }
        assert.equal(await scores.locator('.forecast-score-methodology').count(), 1);
        const methodology = scores.last().locator(':scope > section.forecast-score-methodology:last-child');
        assert.equal(await methodology.getByRole('heading', {name:'评分规则与缺失处理', exact:true}).count(), 1);
        assert.equal(await methodology.locator('summary').count(), 0);
        const formulas = methodology.locator('.forecast-score-formula');
        assert.equal(await formulas.count(), stage === 'small' ? 3 : 1);
        for (const formula of await formulas.all()) assert(await formula.isVisible());
        if (stage !== 'small') {
          // A pending forecast update replaces the score DOM. Resolve and measure
          // both children inside one browser frame, without holding an element handle.
          const layout = await frame.waitForFunction(stage => {
            const pane = document.querySelector('[data-forecast-stage-pane="'+stage+'"].active');
            for (const row of pane?.querySelectorAll('.forecast-score-methodology .forecast-score-formula') || []) {
              const heading = row.querySelector(':scope > h3')?.getBoundingClientRect();
              const term = row.querySelector(':scope > span')?.getBoundingClientRect();
              if (heading?.width && term?.width) return {heading:heading.toJSON(), term:term.toJSON()};
            }
            return false;
          }, stage);
          const positions = await layout.jsonValue();
          await layout.dispose();
          const {heading, term} = positions;
          assert(heading.width > 0 && term.width > 0 &&
            term.left >= heading.right - 1 && term.left < heading.right + 24 &&
            term.top < heading.bottom && heading.top < term.bottom,
            stage+' score heading and first term: '+JSON.stringify(positions));
        }
        const tasks = scores.locator('.forecast-score-detail');
        assert(await tasks.count() >= (stage === 'steady' ? 1 : 2));
        for (const width of [390,1440]) {
          await page.setViewportSize({width,height:900});
          const measurement = await frame.waitForFunction(stage => {
            const pane = document.querySelector('[data-forecast-stage-pane="'+stage+'"].active');
            const referenceHead = pane?.querySelector('.forecast-evidence-controls > .forecast-evidence-group-head');
            const sections = [...(pane?.querySelectorAll('.forecast-score-page .forecast-score-detail') || [])]
              .filter(section => section.getBoundingClientRect().width > 0);
            if (!referenceHead || sections.length < (stage === 'steady' ? 1 : 2)) return false;
            const reference = getComputedStyle(referenceHead);
            return sections.map(section => {
              const header = section.querySelector(':scope > .forecast-score-section-head');
              const title = header.querySelector('h4');
              const purpose = header.querySelector('small');
              const firstText = purpose?.getClientRects()[0];
              const titleBox = title.getBoundingClientRect();
              const style = getComputedStyle(header);
              const rule = header.getBoundingClientRect();
              const bounds = section.getBoundingClientRect();
              const panel = getComputedStyle(section);
              const left = bounds.left + parseFloat(panel.borderLeftWidth) + parseFloat(panel.paddingLeft);
              const right = bounds.right - parseFloat(panel.borderRightWidth) - parseFloat(panel.paddingRight);
              return {
                title:title.textContent, sameLine:style.borderBottom === reference.borderBottom &&
                  style.borderBottomWidth === '1px' && style.borderBottomStyle === 'solid',
                fullWidth:Math.abs(rule.left - left) <= 1 && Math.abs(rule.right - right) <= 1,
                belowTitle:rule.bottom > title.getBoundingClientRect().bottom,
                inlinePurpose:!section.querySelector(':scope > p') && (!purpose || (
                  firstText.left >= titleBox.right && firstText.top < titleBox.bottom &&
                  purpose.getBoundingClientRect().bottom < rule.bottom)),
                single:!section.querySelector(':scope > hr') && getComputedStyle(title).borderBottomWidth === '0px',
              };
            });
          }, stage);
          const dividers = await measurement.jsonValue();
          await measurement.dispose();
          for (const line of dividers) assert(line.sameLine && line.fullWidth && line.belowTitle && line.inlinePurpose && line.single,
            stage + ' ' + width + 'px task divider: ' + JSON.stringify(line));
        }
        assert.equal(await tasks.locator('.forecast-score-detail-table,.score-ledger').count(), 0);
        for (const task of await tasks.all()) {
          const matrix = task.locator('.forecast-ranking-scroll > .forecast-ranking-table');
          if (!await matrix.count()) {
            const empty = task.locator('.empty-image');
            assert((await empty.innerText()).trim());
            assert(await empty.isVisible(), stage + ' empty ranking notice must be visible');
            continue;
          }
          assert.equal(await matrix.count(), 1);
          const result = await matrix.evaluate(table => {
            const candidates = [...table.querySelectorAll('thead th[scope="colgroup"][data-candidate-rank]')];
            const criteria = table.tHead.rows[0].cells[0];
            const labels = [...table.tHead.rows[1].cells];
            const headerCells = [criteria, ...candidates];
            const cards = headerCells.map(cell => cell.querySelector('.forecast-ranking-card'));
            return {
              currentModel:criteria.matches('th.forecast-ranking-criteria[scope="colgroup"][colspan="2"]') &&
                criteria.innerText.includes('当前车型') && criteria.innerText.includes(document.querySelector('#subjectSelect').selectedOptions[0].text),
              joinedHeaders:headerCells.every((header, index) => {
                const start = index === 0 ? 0 : 2 + 3 * (index - 1);
                const groupLabels = labels.slice(start, start + header.colSpan);
                const card = cards[index].getBoundingClientRect();
                const detailRows = [table.tHead.rows[1], ...table.tBodies[0].rows];
                const edgesAligned = detailRows.every(row => {
                  const first = row.cells[start];
                  const last = row.cells[start + header.colSpan - 1];
                  const leftGutter = index === 0 ? 0 : parseFloat(getComputedStyle(first).borderInlineStartWidth);
                  const rightGutter = index === cards.length - 1 ? 0 : parseFloat(getComputedStyle(last).borderInlineEndWidth);
                  return Math.abs(card.left - first.getBoundingClientRect().left - leftGutter) <= 1 &&
                    Math.abs(card.right - last.getBoundingClientRect().right + rightGutter) <= 1;
                });
                return edgesAligned && groupLabels.every(label => Math.abs(label.getBoundingClientRect().top - card.bottom) <= 1) &&
                  Math.abs(table.tBodies[0].rows[0].cells[start].getBoundingClientRect().top -
                    groupLabels[0].getBoundingClientRect().bottom) <= 1;
              }),
              labels:labels.slice(0, 2).map(cell => cell.textContent),
              allLabels:labels.length,
              consistentHeaders:labels.every(cell => cell.scope === 'col' && cell.rowSpan === 1),
              width:[...table.tHead.rows[0].cells].reduce((sum, cell)=>sum + cell.colSpan, 0),
              ranks:candidates.map(th => Number(th.dataset.candidateRank)),
              groupCount:table.querySelectorAll('colgroup.forecast-ranking-candidate').length,
              completeHeaders:candidates.every(th => th.querySelector('.forecast-score-status') && th.querySelector('.forecast-score-bar')),
              rows:[...table.querySelectorAll('tbody tr:has(th[scope="row"])')].map(tr => ({
                cells:[...tr.cells].reduce((sum, cell) => sum + cell.colSpan, 0), weight:tr.querySelector('.forecast-ranking-weight')?.textContent.trim(),
                scores:tr.querySelectorAll('[data-score-field="score"]').length,
                contributions:tr.querySelectorAll('[data-score-field="contribution"]').length,
              })),
            };
          });
          assert(result.ranks.length > 0 && result.ranks.length <= 5 && result.completeHeaders);
          assert.deepEqual(result.ranks, result.ranks.map((_, i) => i+1));
          assert.equal(result.groupCount, result.ranks.length);
          assert(result.currentModel, stage + ' shared column group identifies the current model');
          assert(result.joinedHeaders, stage + ' all model headings join their detail columns without a vertical gap');
          assert.deepEqual(result.labels, ['评分指标',stage==='launch'?'当期权重':'配置权重']);
          assert(result.consistentHeaders, stage + ' each subheader identifies one column');
          assert.equal(result.width, 2 + 3 * result.ranks.length);
          assert.equal(result.allLabels, result.width);
          assert(result.rows.length > 0);
          for (const row of result.rows) {
            assert.equal(row.cells, result.width);
            assert.equal(row.scores, result.ranks.length);
            assert.equal(row.contributions, result.ranks.length);
            assert.match(row.weight, /%|等权/);
          }
        }
        const comparison = tasks.locator('.forecast-ranking-table').filter({has:frame.locator('th[data-candidate-rank="2"]')}).first();
        if (await comparison.count()) {
          for (const width of [1920, 2560]) {
            await page.setViewportSize({width,height:900});
            const groups = await comparison.evaluate(table => [...table.tBodies[0].rows[0].querySelectorAll('[data-score-field="score"]')].map((score, index) => {
              const cells = [score.previousElementSibling, score, score.nextElementSibling];
              const centers = cells.map(cell => { const r=cell.getBoundingClientRect(); return r.left + r.width / 2; });
              const firstLabel = 2 + index * 3;
              const labels = [...table.tHead.rows[1].cells].slice(firstLabel, firstLabel + 3);
              const textCenters = labels.map(label => {
                const range = document.createRange();
                range.selectNodeContents(label);
                const bounds = range.getBoundingClientRect();
                return bounds.left + bounds.width / 2;
              });
              const card = table.tHead.rows[0].cells[index + 1].querySelector('.forecast-ranking-card').getBoundingClientRect();
              const first = cells[0].getBoundingClientRect();
              const mid = cells[1].getBoundingClientRect();
              const last = cells[2].getBoundingClientRect();
              const next = table.tHead.rows[0].cells[index + 2]?.querySelector('.forecast-ranking-card').getBoundingClientRect();
              const groupWidth = first.width + mid.width + last.width;
              return {
                cardAligned:card.left >= first.left - 1 && card.left - first.left <= 16 &&
                  card.right <= last.right + 1 && last.right - card.right <= 16,
                cardGap:next ? next.left - card.right : null,
                tableGap:labels[0].getBoundingClientRect().top - card.bottom,
                refRatio:first.width / groupWidth,
                scoreContribDiff:Math.abs(mid.width - last.width),
                refWider:first.width > mid.width,
                textAligned:Math.abs(textCenters[1] - mid.left - mid.width / 2) <= 4 &&
                  Math.abs(textCenters[2] - last.left - last.width / 2) <= 4,
                boundary:parseFloat(getComputedStyle(cells[0]).borderInlineStartWidth) + parseFloat(getComputedStyle(cells[2]).borderInlineEndWidth),
              };
            }));
            assert(groups.every(group => group.cardAligned && (group.cardGap === null || Math.abs(group.cardGap - 8) <= 0.5) && Math.abs(group.tableGap) <= 1),
              stage+' '+width+'px model cards and their three columns: '+JSON.stringify(groups));
            assert(groups.length >= 2 && groups.every(group => group.refWider && group.refRatio >= 0.36 && group.refRatio <= 0.44 && group.scoreContribDiff <= 2 && group.textAligned && group.boundary >= 1),
              stage+' '+width+'px candidate columns: '+JSON.stringify(groups));
          }
        }
        await page.setViewportSize({width:390, height:900});
        const scrolling = tasks.locator('.forecast-ranking-scroll').filter({has:frame.locator('th[data-candidate-rank="2"]')}).first();
        if (await scrolling.count()) {
          const layout = await scrolling.evaluate(node => {
            const fixed = node.querySelector('tbody th[scope="row"]');
            fixed.scrollIntoView({block:'center'});
            const start = fixed.getBoundingClientRect().left;
            node.scrollLeft = node.scrollWidth;
            const last = node.querySelector('tbody tr:first-child td:last-child').getBoundingClientRect();
            const frame = node.getBoundingClientRect();
            const fixedRect = fixed.getBoundingClientRect();
            const fixedOnTop = [0.25, 0.5, 0.75, 0.95].every(ratio => fixed.contains(document.elementFromPoint(
              fixedRect.left + fixedRect.width * ratio, fixedRect.top + fixedRect.height / 2)));
            const name = node.querySelector('thead .forecast-ranking-target b');
            const range = document.createRange();
            range.selectNodeContents(name);
            const nameRects = [...range.getClientRects()].filter(rect => rect.width);
            const fullNameVisible = nameRects.length > 0 && nameRects.every(rect =>
              rect.left >= frame.left - 1 && rect.right <= fixedRect.right + 1);
            const lastCard = node.querySelector('thead [data-candidate-rank]:last-child .forecast-ranking-card').getBoundingClientRect();
            const currentCard = node.querySelector('thead .forecast-ranking-criteria .forecast-ranking-card').getBoundingClientRect();
            const labelTop = node.querySelector('thead tr:nth-child(2) th').getBoundingClientRect().top;
            const result = {offset:node.scrollLeft, drift:fixedRect.left-start, fixedOnTop, fullNameVisible,
              cardsJoined:[currentCard,lastCard].every(card => Math.abs(card.bottom - labelTop) <= 1),
              pinnedEdgeAligned:Math.abs(currentCard.right - fixedRect.right) <= 1,
              lastCardFits:lastCard.right <= frame.right + 1 && lastCard.left >= fixedRect.right - 1 &&
                lastCard.left <= fixedRect.right + 8,
              lastScoreFits:last.right <= frame.right + 1 && last.left >= fixed.getBoundingClientRect().right - 1,
              documentFits:document.documentElement.scrollWidth <= innerWidth+1};
            node.scrollLeft = 0;
            const header = node.querySelector('thead th.forecast-ranking-criteria[scope="colgroup"]');
            const metric = node.querySelector('thead tr:nth-child(2) th[scope="col"]');
            const score = node.querySelector('thead .forecast-score-bar b');
            header.scrollIntoView({block:'center'});
            const metricRect = metric.getBoundingClientRect();
            const visibleScore = score.getBoundingClientRect();
            node.scrollLeft = (visibleScore.left + visibleScore.width / 2) - (metricRect.left + metricRect.width / 2);
            const headerRect = header.getBoundingClientRect();
            const coveredScore = score.getBoundingClientRect();
            const x = coveredScore.left + coveredScore.width / 2;
            const y = coveredScore.top + coveredScore.height / 2;
            const stickyMetric = metric.getBoundingClientRect();
            result.metricHeaderAligned = Math.abs(stickyMetric.left - fixedRect.left) <= 1 &&
              Math.abs(stickyMetric.right - fixedRect.right) <= 1 &&
              metric.contains(document.elementFromPoint(x, stickyMetric.top + stickyMetric.height / 2));
            result.headerCoversScore = x > Math.max(headerRect.left,frame.left) && x < Math.min(headerRect.right,stickyMetric.right) &&
              y > headerRect.top && y < headerRect.bottom && header.contains(document.elementFromPoint(x, y));
            node.scrollLeft = 0;
            return result;
          });
          assert(layout.offset > 0 && Math.abs(layout.drift) <= 1 && layout.lastScoreFits && layout.documentFits && layout.fixedOnTop);
          assert(layout.cardsJoined && layout.pinnedEdgeAligned, stage + ' sticky and last candidate headings remain aligned after scrolling');
          assert(layout.lastCardFits, stage + ' last candidate card fits beside the sticky indicator column');
          assert(layout.fullNameVisible, stage + ' current model name remains visible at the end of the table');
          assert(layout.metricHeaderAligned, stage + ' sticky metric subheader stays aligned with the body');
          assert(layout.headerCoversScore, stage + ' the visible part of the current-model heading covers the scrolled candidate score');
        }
        await page.setViewportSize({width:1440,height:900});
        if (stage === 'small') {
          const scopes = await scores.locator('.forecast-score-scope').allTextContents();
          assert.equal(scopes.length, 3);
          assert(scopes[0].includes('小订累计完成度'));
          assert(scopes[1].includes('逐日分配'));
          assert(scopes[2].includes('D1 小订分时预测'));
          assert.deepEqual(await methodology.locator('.forecast-score-formula > h4').allTextContents(), ['小订逐日','到天基础曲线','D1 分时']);
          assert.equal(await methodology.locator(':scope > h4').count(), 0);
          assert.equal(await frame.locator('#small-forecast-pane-evidence .forecast-evidence-controls [data-small-source]').count(), 0);
        }
      }
    }
  }
}

async function checkDiagnostic({frame}) {
  // Capture the copy request inside this test page; leave the OS clipboard alone.
  await frame.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {value: {
      writeText: async value => { window.copiedForecastDiagnostic = value; },
    }});
  });
  const menu = frame.locator('.forecast-header-menu');
  await menu.locator(':scope > summary').click();
  const info = menu.locator('[data-live-diagnostic]');
  await info.waitFor();
  const diagnostic = await info.textContent();
  for (const field of ['后台状态','刷新原因','当前显示','template-v1','fixture-v1']) {
    assert(diagnostic.includes(field), diagnostic);
  }
  const copy = menu.locator('[data-copy-live-diagnostic]');
  await copy.click();
  await frame.waitForFunction(() => document.querySelector('[data-copy-live-diagnostic]').textContent === '已复制');
  assert.equal(await frame.evaluate(() => window.copiedForecastDiagnostic), diagnostic);
  await menu.locator(':scope > summary').click();
}

async function checkSharedImport(writer, reader) {
  let requests = 0;
  reader.page.on('request', req => {if (new URL(req.url()).pathname === '/forecast/api/status') requests++;});
  await reader.page.locator('iframe').evaluate(el => {el.style.display='none';});
  const panel = writer.frame.locator('[data-forecast-import="launch"]');
  const manager = panel.locator('.forecast-import-manager');
  assert.equal(await manager.locator('summary').count(), 0);
  for (const width of [1440,390,320]) {
    await writer.page.setViewportSize({width,height:900});
    assert(await manager.locator('[data-forecast-import-mode]').isVisible());
    assert(await manager.evaluate(el => {
      const items = [...el.querySelectorAll('.forecast-import-caption, select, .forecast-upload, button')].filter(n=>n.offsetHeight);
      const centers = items.map(n=>{const b=n.getBoundingClientRect();return Math.round(b.y+b.height/2)});
      return new Set(centers).size <= (innerWidth>=900?1:2) && el.scrollWidth<=el.clientWidth+1;
    }), 'compact import toolbar at '+width);
  }
  await writer.page.setViewportSize({width:1440,height:900});
  const upload = writer.page.waitForRequest(req => req.method() === 'POST' && req.url().includes('/api/imports?'));
  await panel.locator('[data-forecast-import-file]').setInputFiles({
    name:'fixture.csv', mimeType:'text/csv', buffer:Buffer.from('车型（代际）,日期,预测大定,预测锁单\n测试车型 A,2026-11-14,123.5,\n测试车型 A,2026-11-15,100,\n测试车型 A,2026-11-16,200,81\n'),
  });
  const post = await upload;
  await panel.locator('[data-forecast-import-status]').filter({hasText:'已共享'}).waitFor();
  const stored = await (await writer.page.request.get(post.url())).json();
  assert.equal(stored.record.rows[0].quantity, 123.5);
  assert.equal(await panel.locator('[data-forecast-import-result] table').count(), 1);
  const chart = panel.locator('.forecast-compact-line-scroll svg');
  for (const width of [390,1440]) {
    await writer.page.setViewportSize({width,height:900});
    const geometry = await chart.evaluate(el => {
      const dates = [...el.querySelectorAll('text')].filter(t => /^11-1[45]$/.test(t.textContent));
      return {height:el.getBoundingClientRect().height, dates:dates.map(t => {
        const {left,right}=t.getBoundingClientRect();
        return {left,right};
      })};
    });
    assert(geometry.height > 0);
    assert.equal(geometry.dates.length, 2);
    const [first,second] = geometry.dates;
    assert(second.left > first.right, JSON.stringify(geometry));
  }
  const rate = writer.frame.locator('[data-forecast-input="lock"]');
  await rate.evaluate(input => {input.value='75';input.dispatchEvent(new Event('input',{bubbles:true}));});
  await writer.frame.waitForFunction(() =>
    [...document.querySelectorAll('[data-forecast-import="steady"] tbody tr')].some(tr =>
      tr.cells[2].textContent==='81' && tr.cells[3].textContent==='200' && tr.cells[4].textContent==='fixture.csv'));
  // Permit the hide observer to settle, then exercise two complete poll intervals.
  await new Promise(resolve => setTimeout(resolve, 300));
  const hiddenStart = requests;
  await new Promise(resolve => setTimeout(resolve, 31000));
  assert.equal(requests, hiddenStart, 'A hidden portal module polled the forecast status.');
  await reader.page.locator('iframe').evaluate(el => {el.style.display='';});
  const result = reader.frame.locator('[data-forecast-import="launch"] [data-forecast-import-result]');
  await result.filter({hasText:'124'}).waitFor({timeout:20000});
  assert(requests > hiddenStart, 'Restoring the iframe must resume polling.');
  await reader.page.reload();
  await reader.page.frameLocator('iframe').locator('[data-forecast-import="launch"] [data-forecast-import-result]').filter({hasText:'124'}).waitFor();
}

(async () => {
  const browser = await chromium.launch({headless:true, channel:process.env.FORECAST_TEST_BROWSER || 'msedge'});
  try {
    if (!process.argv.includes('--portal-fixture')) {
      const page = await browser.newPage({viewport:{width:1440,height:900}});
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      const file = process.env.FORECAST_HTML || path.resolve(__dirname, '../../../output_file/static/鸿蒙智行销量预测.html');
      await page.goto(pathToFileURL(file).href);
      await page.locator('.forecast-workspace').waitFor();
      await checkLayout(page, page.mainFrame(), {singleCampaign:false});
      const decision = page.locator('[data-forecast-decision-chart="parameter"]');
      assert(!(await decision.textContent()).includes('退订率'));
      assert(await page.locator('[data-forecast-progress-actual-small]').count());
      assert.deepEqual(errors, []);
      console.log('PASS generated static page, responsive controls and three forecast stages');
      return;
    }
    const server = await startFixture();
    try {
      const errors = [];
      const writer = await openPortal(browser, server.origin, errors);
      await checkResearchNav(writer, server.origin);
      if(process.argv.includes('--research-only')){
        assert.deepEqual(errors, []);
        console.log('PASS integrated comparison, report refresh and return to forecast');
        return;
      }
      await checkLayout(writer.page, writer.frame, {singleCampaign:true});
      await checkDiagnostic(writer);
      const reader = await openPortal(browser, server.origin, errors);
      await checkSharedImport(writer, reader);
      // The fixture business date is Nov 14. Moving launch to Nov 2 makes today D13.
      const days = writer.frame.locator('[data-forecast-target="days"]');
      const launchDate = writer.frame.locator('[data-forecast-target="launchDate"]');
      await days.fill('25');
      await days.dispatchEvent('change');
      await launchDate.fill('2026-11-02');
      await launchDate.dispatchEvent('change');
      await writer.frame.locator('.forecast-header-status > [data-forecast-current-day]').filter({hasText:/D13\b/}).waitFor();
      assert.equal(await writer.frame.locator('.forecast-header-menu[open]').count(), 0);
      assert.deepEqual(errors, []);
      console.log('PASS embedded responsive navigation, keyboard focus, independent shared import and hidden iframe polling');
    } finally { await server.close(); }
  } finally { await browser.close(); }
})().catch(error => {console.error(error); process.exitCode=1;});
