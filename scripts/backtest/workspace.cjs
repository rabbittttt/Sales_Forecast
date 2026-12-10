// Replay a dated workspace through the same HTML, scripts and controls as the forecast page.
const fs = require('node:fs');
const path = require('node:path');
const {gzipSync} = require('node:zlib');

const templates = path.join(__dirname, '../generate_html/templates');
const read = name => fs.readFileSync(path.join(templates, name), 'utf8');
const bundle = read('dashboard.js').replace(/^\/\* @include ([\w-]+\.js) \*\/\r?$/gm,
  (_, name) => read(name));
const scripts = [read('forecast-import.js'), read('forecast-math.js'), bundle].join('\n');
const shell = read('dashboard.html').replace('<script>__DASHBOARD_JS__</script>', '<script src="/app.js"></script>')
  .replace('__DASHBOARD_CSS__', '').replaceAll('__DASHBOARD_TITLE__', '销量预测回测')
  .replaceAll(/__(?:FAVICON|BRAND_LOGO)__/g, 'data:,');
const packed = value => gzipSync(JSON.stringify(value), {level: 1}).toString('base64');
let browserPromise;

function browser() {
  if (!browserPromise) {
    const locator = process.env.PLAYWRIGHT_MODULE || require.resolve('playwright', {
      paths: [path.join(__dirname, '../../.test_runtime'), __dirname, ...require('node:module').globalPaths],
    });
    const {chromium} = require(locator);
    const channel = process.env.FORECAST_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : undefined);
    browserPromise = chromium.launch({headless: true, channel, args: ['--disable-back-forward-cache']});
  }
  return browserPromise;
}

function replayPage({data, target, checkpoint}) {
  const owner = {id: 'replay', type: 'generation', modules: ['sales_forecast'],
    name: target.primary_generation || target.name};
  const main = {
    app_mode: 'forecast', subjects: [owner], raw_files: [], chart_assets: {},
    meta: {generated_at: timestamp(checkpoint)},
    config: {forecast_as_of_date: checkpoint.asOf, module_order: ['sales_forecast'],
      module_labels: {sales_forecast: '销量预测'}, grain_labels: {week: '周'}},
  };
  // Always select the campaign through linkedForecastData(). The generic landing
  // target's terminal fallback fields are not information about this historical subject.
  const workspace = {kind: 'forecast_workspace', title: '销量预测', data: {...data, target: {}}};
  const view = {periods: ['预测'], default_period: '预测', pages: {'预测': {layout: 'workspace', workspace}}};
  const blocks = {'replay|sales_forecast': packed({views: {week: view}})};
  return shell.replace('__DASHBOARD_DATA__', packed(main)).replace('__DASHBOARD_BLOCKS__', JSON.stringify(blocks));
}

function timestamp({asOf, hourEnd}) {
  if (hourEnd == null) return asOf + 'T00:00:00';
  if (!Number.isInteger(hourEnd) || hourEnd < 0 || hourEnd > 23) throw new Error('回测截止小时无效');
  return asOf + 'T' + String(hourEnd).padStart(2, '0') + ':59:59';
}

let sessionPromise;
let queue = Promise.resolve();

async function openSession() {
  const context = await (await browser()).newContext({locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block'});
  await context.addInitScript(() => {
    if (location.hostname === 'replay.invalid') {
      localStorage.clear();
      sessionStorage.clear();
    }
  });
  const page = await context.newPage();
  const session = {page, html: '', visits: 0};
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'replay.invalid') return route.abort();
    if (url.pathname === '/app.js') return route.fulfill({contentType: 'text/javascript', body: scripts});
    if (url.pathname === '/') return route.fulfill({contentType: 'text/html; charset=utf-8', body: session.html});
    return route.abort();
  });
  return session;
}

async function visit(input, reader, args) {
  const {checkpoint, target} = input;
  const session = await (sessionPromise ||= openSession());
  const {page} = session;
  session.html = replayPage(input);
  // A distinct URL forces a new document for identical model/date combinations.
  const params = new URLSearchParams({subject: 'replay', forecastStage: checkpoint.stage,
    forecastCampaign: target.name, replay: String(++session.visits)});
  let onError;
  const failed = new Promise((_, reject) => { onError = reject; });
  page.once('pageerror', onError);
  try {
    const ready = async () => {
      await page.goto('http://replay.invalid/?' + params);
      await page.locator('#page[data-view-key="replay|sales_forecast"]').waitFor({state: 'attached'});
      const root = page.locator('.forecast-workspace.forecast-v2');
      const mounted = await root.evaluate(el => el._forecastComparison?.name);
      if (mounted !== target.name) throw new Error('回测车型选择不一致 ' + mounted + ' / ' + target.name);
      return root.evaluate(reader, args);
    };
    return await Promise.race([ready(), failed]);
  } finally {
    page.off('pageerror', onError);
    session.html = '';
    if (session.visits % 4 === 0 && typeof page.requestGC === 'function') await page.requestGC();
  }
}

function evaluate(input, reader, args = null) {
  const result = queue.then(() => visit(input, reader, args));
  queue = result.then(() => undefined, () => undefined);
  return result;
}

async function close() {
  await queue;
  if (browserPromise) {
    try { await (await browserPromise).close(); }
    finally { sessionPromise = undefined; browserPromise = undefined; }
  }
}

module.exports = {evaluate, close, timestamp};
