// Replay a dated workspace through the same HTML, scripts and controls as the forecast page.
const fs = require('node:fs');
const path = require('node:path');
const {gzipSync} = require('node:zlib');

const templates = path.join(__dirname, '../generate_html/templates');
const read = name => fs.readFileSync(path.join(templates, name), 'utf8');
const bundle = read('dashboard.js').replace(/^\/\* @include ([\w-]+\.js) \*\/\r?$/gm,
  (_, name) => read(name));
// Observe exact inputs before the UI rounds percentages for display. This hook
// is loaded only by the isolated replay document. It never changes arguments,
// return values or the published dashboard.
function observeInputs() {
  window.replayInputs = {};
  for (const name of ['launchProgressTerminal', 'launchParameterTerminal']) {
    const evaluate = window.ForecastMath[name];
    window.ForecastMath[name] = input => {
      window.replayInputs[name] = {...input};
      return evaluate(input);
    };
  }
}
// Only the isolated replay bundle can see these closures. The captured
// workspace still runs its normal ranking and formulas without any edits.
function expose(source, anchor, expression) {
  if (source.split(anchor).length !== 2) throw Error('回测输入位置已变化：' + anchor);
  return source.replace(anchor, expression + anchor);
}
function instrument(source) {
  source = expose(source, 'renderEvidence(target,displayStage,{total,actualRows,targetDays,rows,d1,hourly,error:message,displayDays:extended&&!message?rows.length:targetDays});',
    'root._tuneSmallInputs={ranked,selectedRefs,hourlyContext,stageEligible,target,targetDays,actualTotal,checked,hourly,extended,rebasedForecastCompletion,rebasedForecastCompletionCurve};');
  source = expose(source, 'root._steadyForecastUpdate=update;', 'root._tuneSteady={ranked,weights,selects,update,itemKey};');
  return expose(source, 'root._forecastComparison={name:target.name,',
    'root._tuneLaunch=()=>({target,rankedForTask,scoredForTask,scoreEligibility,scoreSpecsForStage,actualSignals,absoluteStage,rebasedForecastCompletion,slotWeight,refs,adaptedDailyOrders,stageInfo,rawDataError,historyComplete,endedComplete,d1Unavailable,componentsReady,effectiveDays,hasSmall,small,baseConversion,baseShare,directD1,d1Ratio,actualSmall,actualDirect,actualGross,anchorSmall,anchorDirect,partial,smallCompletion,directCompletion});');
}
const tuners = ['small','launch'].map(stage => path.join(__dirname,'tune_'+stage+'.js'))
  .map(file=>fs.readFileSync(file,'utf8'));
const scripts = [read('forecast-import.js'), read('forecast-math.js'), '(' + observeInputs + ')();', ...tuners, instrument(bundle)].join('\n');

function evaluateVariations(root, checkpoint) {
  const tune = {small:window.tuneSmall,launch:window.tuneLaunch}[checkpoint.stage];
  return tune ? tune(root, checkpoint) : {};
}

function readSignals(root, stage) {
  const refs = {};
  const cards = stage === 'launch' ? '[data-forecast-task]' : '[data-lifecycle-reference^="' + stage + '-"]';
  for (const card of root.querySelectorAll(cards)) {
    const task = card.dataset.forecastTask || card.dataset.lifecycleReference;
    const weights = [...card.querySelectorAll('[data-forecast-ref-weight],[data-lifecycle-weight]')];
    const selected = [...card.querySelectorAll('[data-forecast-ref],[data-lifecycle-ref]')];
    refs[task] = selected.flatMap((control, index) => {
      const option = control.selectedOptions[0];
      if (!control.value || option?.disabled) return [];
      return [{model: option?.dataset.model || control.value, weight: weights[index]?.valueAsNumber ?? null}];
    });
  }
  if (stage !== 'launch') return {refs};
  const {launchProgressTerminal: p, launchParameterTerminal: q} = window.replayInputs;
  if (!p || !q) throw new Error('未能读取首销公式输入');
  const valid = p.historyComplete && !p.rawDataError && p.effectiveDays > 0;
  return {
    refs, smallTotal: q.hasSmall ? q.small : null,
    observedParts: {
      gross: valid ? p.actualGross : null,
      small_to_big: valid && p.componentsReady && p.hasSmall ? p.actualSmall : null,
      direct: valid && p.componentsReady ? p.actualDirect : null,
    },
    progress: {small_to_big: p.hasSmall ? p.smallCompletion : null, direct: p.directCompletion},
    conversion: q.hasSmall ? q.baseConversion : null,
    direct_share: q.hasSmall ? q.baseShare : null,
  };
}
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
  // Keep this campaign's own observations for its D1 calculation. Other
  // ongoing reservations cannot supply a settled comparison curve.
  const small_order_history = (data.small_order_history || []).filter(item =>
    (item.model === target.name || item.generation === target.name) ||
    (item.small_end_date && item.small_end_date < checkpoint.asOf && item.total_complete));
  const workspace = {kind: 'forecast_workspace', title: '销量预测', data: {...data, small_order_history, target: {}}};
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
      // Capture the untouched baseline before sensitivity scenarios edit inputs.
      const signals = await root.evaluate(readSignals, checkpoint.stage);
      const {stage,model,cutoff,asOf,label,day,hourEnd} = checkpoint;
      const variants = await root.evaluate(evaluateVariations,{stage,model,cutoff,asOf,label,day,hourEnd});
      const result = await root.evaluate(reader,args);
      const context = {node:target.node,hasPrice:Number.isFinite(target.price_yuan)&&target.price_yuan>0,
        blindFlag:typeof target.blind_order==='boolean'?target.blind_order:null};
      if (!Array.isArray(result)) return {...signals,...context,...result};
      return result.map(row => ({...signals,...context,...row,variants:variants?.[row.method]?.[row.metric] || {}}));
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
