// Verify the generated standalone page and production presentation adapters.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const project = path.resolve(__dirname, '../../..');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || path.join(project, '.test_runtime/node_modules/playwright'));
const output = path.join(project, 'output_file/.test_outputs/forecast_layout_20261116');
const html = process.env.FORECAST_HTML || path.join(project, 'output_file/static/鸿蒙智行销量预测.html');
const script = require('./template_source.cjs').readTemplate(path.join(__dirname, '../templates/dashboard.js'));
const productionFunction = name => {
  const start = script.indexOf(`  function ${name}(`);
  const end = script.indexOf('\n  function ', start + 1);
  assert(start >= 0 && end > start, `Production function not found: ${name}`);
  return script.slice(start, end);
};
const pageUrl = view => {
  const url = pathToFileURL(html);
  url.search = new URLSearchParams({module: 'sales_forecast', subject: '问界 M9 2026款', forecastStage: 'launch', forecastView: view});
  return url.href;
};
const ready = page => page.waitForFunction(() => document.querySelector('#page')?.getAttribute('aria-busy') === 'false' && document.querySelector('.forecast-workspace')?._forecastComparison);
const snapshot = page => page.locator('.forecast-workspace').evaluate(root => JSON.stringify(root._forecastComparison));
const screenshot = (page, name) => page.screenshot({path: path.join(output, name + '.png'), fullPage: true});

async function checkParameterRows(controls) {
  const parameters = controls.locator('[data-forecast-region="parameters"]');
  const common = controls.locator('[data-forecast-region="common"]');
  const leftRows = [parameters.locator('.forecast-progress-controls'), parameters.locator('.forecast-parameter-controls')];
  const rightRows = [common.locator('.forecast-common-grid'), common.locator('.forecast-calendar-group')];
  const paired = (await controls.boundingBox()).width >= 1020;
  const left = await parameters.boundingBox(), right = await common.boundingBox();
  if (paired) {
    assert(Math.abs(left.y - right.y) <= 1 && Math.abs(left.y + left.height - right.y - right.height) <= 1);
  } else {
    assert(right.y >= left.y + left.height);
  }
  for (let i = 0; i < leftRows.length; i++) {
    const a = await leftRows[i].boundingBox(), b = await rightRows[i].boundingBox();
    assert(a.y >= left.y && b.y >= right.y);
    if (paired) {
      assert(Math.abs(a.y - b.y) <= 1, 'Corresponding parameter sections must start together');
      assert(Math.abs(a.y + a.height - b.y - b.height) <= 1, 'Corresponding parameter sections must end together');
      const pair = i === 0 ? ['.forecast-d1-card', '.forecast-common-lock'] : ['.forecast-weight-group'];
      for (const selector of pair) {
        const partner = await common.locator(selector).boundingBox();
        assert(Math.abs(a.y - partner.y) <= 1 && Math.abs(a.height - partner.height) <= 1, selector + ' must match its row');
      }
    }
    if (i === 1) {
      const firstLeft = await leftRows[0].boundingBox(), firstRight = await rightRows[0].boundingBox();
      assert(a.y >= firstLeft.y + firstLeft.height && b.y >= firstRight.y + firstRight.height);
    }
  }
}

(async () => {
  fs.mkdirSync(output, {recursive: true});
  const browser = await chromium.launch({headless: true, channel: 'msedge'});
  const errors = [], report = {checks: [], screenshots: [], errors};
  const contextOptions = {viewport: {width: 1365, height: 900}, reducedMotion: 'reduce', timezoneId: 'Asia/Shanghai'};
  const attachErrors = page => page.on('pageerror', error => errors.push(error.message));
  try {
    // A legacy params URL remains usable, with all controls in the evidence tab.
    const draftContext = await browser.newContext(contextOptions), draftPage = await draftContext.newPage();
    attachErrors(draftPage);
    await draftPage.goto(pageUrl('params'));
    await ready(draftPage);
    assert.equal(await draftPage.locator('[data-forecast-tab="params"],.forecast-parameters-pane').count(), 0);
    assert.equal(await draftPage.locator('[data-forecast-tab="evidence"]').getAttribute('aria-selected'), 'true');
    assert.equal(new URL(draftPage.url()).searchParams.get('forecastView'), 'evidence');
    const evidence = draftPage.locator('#forecast-pane-evidence');
    assert(await evidence.evaluate(pane => pane.firstElementChild?.matches('[data-forecast-region="controls"]')));
    assert.equal(await evidence.locator('[data-forecast-region="controls"] .forecast-parameter-rail').count(), 1);
    const sourceConfig = await draftPage.locator('.forecast-workspace').getAttribute('data-forecast-config');
    const input = field => draftPage.locator(`[data-forecast-input="${field}"]`);
    await draftPage.locator('[data-forecast-target="launchDate"]').fill('2080-01-01');
    await draftPage.locator('[data-forecast-target="launchDate"]').dispatchEvent('change');
    await input('small').fill('10000');
    await input('conversion').fill('40');
    await input('direct').fill('50');
    await draftPage.waitForFunction(() => document.querySelector('.forecast-workspace')._forecastComparison.scenarios.parameter.gross === 8000);
    for (const selector of ['.forecast-progress-controls details','.forecast-allocation-details']) {
      const disclosure = evidence.locator(selector);
      await disclosure.locator(':scope > summary').click();
      assert(await disclosure.locator('p').isVisible(), 'The active forecast explanation should open');
      await checkParameterRows(evidence.locator('.forecast-evidence-controls'));
      await disclosure.locator(':scope > summary').click();
    }
    await input('d1Gross').fill('500');
    await draftPage.waitForFunction(() => document.querySelector('[data-forecast-d1-value]').textContent === '500');
    await input('lock').fill('101');
    await draftPage.waitForFunction(() => document.querySelector('[data-forecast-input="lock"]').getAttribute('aria-invalid') === 'true');
    await input('lock').fill('77');
    await draftPage.waitForFunction(() => document.querySelector('[data-forecast-input="lock"]').getAttribute('aria-invalid') === 'false');
    for (const field of ['d1Gross', 'lock']) await input(field).locator('..').locator('.forecast-field-reset').click();
    await input('conversion').fill('25');
    await draftPage.waitForFunction(() => document.querySelector('.forecast-workspace')._forecastComparison.scenarios.parameter.gross === 5000);
    assert.equal(await draftPage.locator('.forecast-workspace').getAttribute('data-forecast-config'), sourceConfig);
    await draftPage.reload();
    await ready(draftPage);
    await draftPage.waitForFunction(() => document.querySelector('[data-forecast-input="conversion"]').value === '25' && document.querySelector('.forecast-workspace')._forecastComparison.scenarios.parameter.gross === 5000);
    assert.equal(await draftPage.locator('[data-forecast-target="launchDate"]').inputValue(), '2080-01-01');
    report.checks.push('legacy params URL redirects to evidence; parameters recalculate and manual draft survives reload');
    const navigation = draftPage.locator('#forecastNavParameters');
    const targetInputs = navigation.locator('[data-forecast-target]');
    const expectedFields = ['tier', 'energy', 'node', 'smallStartDate', 'smallPeriod', 'smallDays', 'launchDate', 'period', 'days'].sort();
    const fieldNames = () => targetInputs.evaluateAll(inputs => inputs.map(input => input.dataset.forecastTarget).sort());
    assert.deepEqual(await fieldNames(), expectedFields);
    assert.equal(await draftPage.locator('[data-forecast-target]').count(), expectedFields.length);
    const wideLayout = await navigation.evaluate(menu => {
      const stage = document.querySelector('#subjectSelect').getBoundingClientRect();
      const controls = [...menu.querySelectorAll('[data-forecast-target]')].map(input => input.getBoundingClientRect());
      return menu.open && controls.every(box =>
        box.width > 0 && box.left >= stage.right && box.right <= innerWidth &&
        box.top < stage.bottom && box.bottom > stage.top);
    });
    assert(wideLayout, 'All nine fields share the model selection row on a wide screen');

    const days = navigation.locator('[data-forecast-target="days"]');
    const changedDays = (await days.inputValue()) === '5' ? '6' : '5';
    await days.fill(changedDays);
    await days.dispatchEvent('change');
    await draftPage.waitForFunction(value => document.querySelector('[data-forecast-time-summary]').textContent.includes('共' + value + '天'), changedDays);
    await draftPage.reload();
    await ready(draftPage);
    assert.equal(await days.inputValue(), changedDays);
    const subject = draftPage.locator('#subjectSelect');
    const firstModel = await subject.inputValue();
    const nextModel = await subject.evaluate(select => [...select.options].find(option => option.value !== select.value)?.value);
    assert(nextModel, 'Model switching requires a second forecast model');
    for (const id of [nextModel, firstModel]) {
      await subject.selectOption(id);
      await draftPage.waitForFunction(id => document.querySelector('.forecast-workspace')?._forecastSubjectId.split('|')[0] === id &&
        document.querySelector('#page').getAttribute('aria-busy') === 'false', id);
      const launchDate = navigation.locator('[data-forecast-target="launchDate"]');
      if (id === firstModel) {
        assert.equal(await days.inputValue(), changedDays);
        assert.equal(await launchDate.inputValue(), '2080-01-01');
      } else {
        const target = JSON.parse(await draftPage.locator('.forecast-workspace').getAttribute('data-forecast-config')).target;
        assert.equal(await launchDate.inputValue(), target.launch_date || '');
      }
    }
    for (const stage of ['small', 'steady', 'launch']) {
      const stageButton = draftPage.locator('[data-forecast-nav="' + stage + '"]');
      await stageButton.click();
      await draftPage.waitForFunction(id => document.querySelector('[data-forecast-nav="' + id + '"]')?.getAttribute('aria-current') === 'page', stage);
      assert.deepEqual(await fieldNames(), expectedFields);
      assert.equal(await draftPage.locator('[data-forecast-target]').count(), expectedFields.length);
    }
    for (const width of [1024, 390]) {
      await draftPage.setViewportSize({width, height: 850});
      const summary = navigation.locator('summary');
      await summary.waitFor({state: 'visible'});
      assert.equal(await navigation.evaluate(menu => menu.open), false);
      await summary.click();
      assert(await days.isVisible());
      assert(await targetInputs.evaluateAll(inputs => inputs.every(input => {
        const box = input.getBoundingClientRect();
        return box.width > 0 && box.left >= 0 && box.right <= innerWidth + 1;
      })), width + 'px: fields are usable within the viewport');
      await days.press('Escape');
      assert.equal(await navigation.evaluate(menu => menu.open), false);
    }
    report.checks.push('navigation owns nine unique fields; model drafts, stage changes, compact menu and time calculations work');
    await draftContext.close();

    // A fresh browser context uses the real, untouched launch data for both methods.
    const context = await browser.newContext(contextOptions), page = await context.newPage();
    attachErrors(page);
    await page.goto(pageUrl('result'));
    await ready(page);
    const original = await snapshot(page);
    for (const method of ['progress', 'parameter']) {
      const chart = page.locator(`[data-forecast-decision-chart="${method}"]`);
      const actual = await chart.evaluate(node => ({
        headers: [...node.querySelectorAll('thead th')].map(cell => cell.textContent),
        values: [...node.querySelectorAll('tbody tr')].map(row => row.cells[2]?.textContent),
        quantities: [...node.querySelectorAll('[data-forecast-quantity-label]')].map(label => label.textContent),
        tooltip: node.querySelector('svg title')?.textContent || '',
      }));
      const expected = await page.locator('.forecast-workspace').evaluate((root, method) => root._forecastComparison.scenarios[method].rows.map(row => typeof row.daily_gross === 'number' && Number.isFinite(row.daily_gross) ? new Intl.NumberFormat('zh-CN').format(row.daily_gross) : '—'), method);
      assert(expected.length > 1, `${method}: the real launch fixture must contain multiple dates`);
      assert.deepEqual(actual.values, expected, `${method}: conclusion table must display daily quantities`);
      assert(actual.headers[2].includes('单日大定'));
      assert(!actual.headers.some(label => /累计(?:销量|大定)(?:（单）)?$/.test(label)));
      assert.equal(actual.headers.filter(label => /(?:单日|当日)大定/.test(label)).length, 1, 'Only one daily quantity column is needed');
      assert.deepEqual(actual.quantities, expected.filter(value => value !== '—'));
    }
    assert.equal(await snapshot(page), original, 'Chart presentation must not change the forecast source');
    await page.locator('[data-forecast-decision-chart="progress"]').scrollIntoViewIfNeeded();
    await screenshot(page, 'desktop-launch-daily'); report.screenshots.push('desktop-launch-daily.png');
    report.checks.push('both launch method charts and value tables use existing daily quantities without changing predictions');

    // Exercise missing values and true zero directly through the production adapters.
    const adapters = await page.evaluate(({quantity, decision, score}) => {
      const fmt = value => typeof value === 'number' && Number.isFinite(value) ? new Intl.NumberFormat('zh-CN').format(value) : '—';
      const esc = value => String(value ?? '').replace(/[&<>\"]/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[char]));
      const api = new Function('fmt', 'esc', `'use strict';\n${quantity}\n${decision}\n${score}\nreturn {renderForecastDecisionChartV2,compactForecastScorePage};`)(fmt, esc);
      const rows = Object.freeze([
        Object.freeze({day: 'D1', date: '2026-11-01', actual: true, daily_gross: 0, cumulative_gross: 100}),
        Object.freeze({day: 'D2', date: '2026-11-02', missing: true, daily_gross: null, cumulative_gross: null}),
        Object.freeze({day: 'D3', date: '2026-11-03', actual: false, daily_gross: 37, cumulative_gross: 137}),
      ]);
      const before = JSON.stringify(rows), container = document.createElement('div');
      container.innerHTML = '<div data-forecast-decision-chart="progress"></div>';
      api.renderForecastDecisionChartV2(container, rows, 'progress');
      const values = [...container.querySelectorAll('tbody tr')].map(row => row.cells[2].textContent);
      const labels = [...container.querySelectorAll('[data-forecast-quantity-label]')].map(label => label.textContent);
      const scores = document.createElement('div');
      scores.innerHTML = '<div class="forecast-score-page"><div class="forecast-score-detail-table"><table><thead><tr><th>排名</th><th>车型</th><th>总分</th><th>有效项</th><th>明细</th></tr></thead><tbody><tr><td>1</td><td>测试车型</td><td>80</td><td>3</td><td>真实明细</td></tr></tbody></table></div></div>';
      api.compactForecastScorePage(scores);
      api.compactForecastScorePage(scores);
      const headings = scores.querySelectorAll('.forecast-candidate-heading');
      return {values, labels, unchanged: JSON.stringify(rows) === before, headingCount: headings.length,
        heading: headings[0].textContent, detail: headings[0].nextSibling.textContent};
    }, {quantity: productionFunction('renderForecastQuantityChart'), decision: productionFunction('renderForecastDecisionChartV2'), score: productionFunction('compactForecastScorePage')});
    assert.deepEqual(adapters.values, ['0', '—', '37']);
    assert.deepEqual(adapters.labels, ['0', '37']);
    assert(adapters.unchanged);
    assert.equal(adapters.headingCount, 1);
    assert.match(adapters.heading, /测试车型/);
    assert.equal(adapters.detail, '真实明细');
    report.checks.push('true zero and missing daily data remain distinct; compaction preserves one candidate heading and its evidence');

    for (const stage of ['small', 'launch', 'steady']) {
      await page.locator(`[data-forecast-nav="${stage}"]`).click();
      await page.locator('[data-forecast-tab="score"]').click();
      const scope = page.locator(`[data-forecast-stage-pane="${stage}"]`);
      const sections = scope.locator('.forecast-score-detail');
      let checked = 0;
      for (const section of await sections.all()) {
        const task = await section.locator('h4').innerText();
        const table = section.locator('.forecast-score-detail-table');
        const headings = table.locator('.forecast-candidate-heading');
        const count = await headings.count();
        assert.equal(await table.locator('.forecast-candidate-heading + .score-ledger:visible').count(), count, stage + '/' + task);
        assert.equal(await table.locator('details .score-ledger').count(), 0);
        for (const heading of await headings.all()) {
          assert.doesNotMatch(await heading.innerText(), /评分明细/);
        }
        checked += count;
      }
      if (stage === 'launch') {
        await page.locator('[data-forecast-tab="evidence"]').click();
        const jump = scope.locator('[data-forecast-score-jump]').last();
        const key = await jump.getAttribute('data-forecast-score-jump');
        await jump.click();
        await page.waitForFunction(key => document.activeElement?.dataset.launchScoreTask === key, key);
        assert.deepEqual(await sections.evaluateAll(nodes => nodes.map(n => n.dataset.launchScoreTask).sort()),
          await scope.locator('[data-forecast-score-jump]').evaluateAll(buttons => buttons.map(b => b.dataset.forecastScoreJump).sort()));
      }
      assert(checked > 0, `${stage}: at least one score task must have detail rows`);
      report.checks.push(`${stage}: ${checked} candidate score ledgers permanently visible`);
    }
    assert.equal(await snapshot(page), original, 'Viewing scoring details must not alter launch predictions');
    await screenshot(page, 'desktop-expanded-scores'); report.screenshots.push('desktop-expanded-scores.png');

    // Controls stay at the beginning of evidence on narrow screens as on desktop.
    await page.locator('[data-forecast-nav="launch"]').click();
    await page.locator('[data-forecast-tab="evidence"]').click();
    for (const viewport of [{width: 1365, height: 900}, {width: 375, height: 812}, {width: 812, height: 375}]) {
      await page.setViewportSize(viewport);
      await page.locator('#forecast-pane-evidence [data-forecast-region="controls"]').scrollIntoViewIfNeeded();
      assert(await page.locator('#forecast-pane-evidence').evaluate(pane => pane.firstElementChild?.matches('[data-forecast-region="controls"]')));
      const size = await page.evaluate(() => ({scroll: document.documentElement.scrollWidth, viewport: innerWidth}));
      assert(size.scroll <= size.viewport + 2, `${viewport.width}px: document must not overflow horizontally`);
      const controls = page.locator('#forecast-pane-evidence .forecast-evidence-controls');
      const parameters = controls.locator('[data-forecast-region="parameters"]');
      const common = controls.locator('[data-forecast-region="common"]');
      await checkParameterRows(controls);
      const disclosures = [parameters.locator('.forecast-progress-controls details'), common.locator('.forecast-d1-details'),
        common.locator('.forecast-allocation-details'), common.locator('.forecast-weight-batch')];
      for (const disclosure of disclosures) {
        if (await disclosure.isVisible()) await disclosure.locator(':scope > summary').click();
      }
      await checkParameterRows(controls);
      assert(await common.locator('[data-forecast-input="lock"]').isVisible());
      for (const disclosure of disclosures) {
        if (!await disclosure.isVisible()) continue;
        const content = disclosure.locator(':scope > :last-child');
        assert(await content.isVisible());
        const section = await disclosure.boundingBox(), box = await content.boundingBox();
        assert(box.y >= section.y && box.y + box.height <= section.y + section.height + 1);
      }
      for (const disclosure of disclosures) {
        if (await disclosure.isVisible()) await disclosure.locator(':scope > summary').click();
      }
      const name = `evidence-${viewport.width}x${viewport.height}`;
      await screenshot(page, name); report.screenshots.push(name + '.png');
    }
    assert.deepEqual(errors, []);
    await context.close();
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({checks: report.checks, screenshots: report.screenshots, errors}, null, 2));
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
