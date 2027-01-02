// Git supplies the proposed tips on stdin. Test the outgoing commits, even
// when the working tree has unrelated edits or a different branch checked out.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const root = path.resolve(__dirname, '../../..');
const git = (...args) => execFileSync('git', args, {cwd:root, encoding:'utf8'}).trim();
const checked = new Set();

function verify(sha, checkCalculations, checkReport, checkUI) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forecast-push-'));
  function checkout(source, name, revision) {
    const dir = path.join(tmp, name);
    git('clone', '--local', '--quiet', '--shared', '--no-checkout', source, dir);
    git('-C', dir, 'checkout', '--quiet', '--detach', revision);
    return dir;
  }
  try {
    const candidate = checkout(root, 'candidate', sha);
    const cwd = path.join(candidate, 'scripts/generate_html');
    const python = require('./shared_python.cjs')(process.env.FORECAST_TEST_PYTHON);
    if (checkReport) {
      execFileSync(python, ['-B', '-m', 'unittest', 'tests.test_report_route'],
        {cwd, env:{...process.env, PYTHONUTF8:'1'}, stdio:'inherit'});
    }
    if (!checkUI) return;
    const refs = JSON.parse(fs.readFileSync(path.join(cwd, 'tests/portal_visual_refs.json'), 'utf8'));
    const env = {...process.env, PYTHONUTF8:'1',
      FORECAST_TEST_PYTHON:python,
      PLAYWRIGHT_MODULE:process.env.PLAYWRIGHT_MODULE || path.join(root,'.test_runtime/node_modules/playwright'),
      PLANHUB_TEST_ROOT:checkout(path.resolve(root,'../计划工作台'), 'portal', refs.portal),
      PLANHUB_TEST_PORT:'0', PLANHUB_TEST_LIVE_URL:'',
      FORECAST_SCREENSHOTS:path.join(root,'.test_outputs','pre-push',sha)};
    console.log('Checking forecast UI before push:', sha);
    if (checkCalculations) {
      execFileSync(env.FORECAST_TEST_PYTHON, ['-B', '-m', 'unittest',
        'tests.test_audit_20261011', 'tests.test_audit_20261023', 'tests.test_small_daily_reference'],
        {cwd, env, stdio:'inherit'});
    }
    for (const args of [['tests/forecast_page_smoke.cjs','--portal-fixture'], ['tests/portal_visual.cjs','--functional']]) {
      execFileSync(process.execPath, args, {cwd, env, stdio:'inherit'});
    }
  } finally {
    fs.rmSync(tmp, {recursive:true, force:true, maxRetries:3});
  }
}

try {
  for (const line of fs.readFileSync(0,'utf8').trim().split(/\r?\n/)) {
    if (!line) continue;
    const [, sha, ref, previous] = line.split(' ');
    if (!ref.startsWith('refs/heads/') || /^0+$/.test(sha) || checked.has(sha)) continue;
    const changed = /^0+$/.test(previous) ? null : git('diff','--name-only',previous,sha,'--',
      'scripts/backtest/report_job.py','scripts/backtest/*.js','scripts/backtest/*.html',
      'scripts/generate_html/templates','scripts/generate_html/tests','.githooks','.github/workflows');
    if (changed === '') continue;
    const reportFiles = new Set(['scripts/backtest/report_job.py', 'scripts/generate_html/tests/test_report_route.py']);
    const paths = changed?.split(/\r?\n/);
    const checkReport = !paths || paths.some(file => reportFiles.has(file));
    const checkUI = !paths || paths.some(file => !reportFiles.has(file));
    const checkCalculations = !paths || /\/(small-order-workspace|launch-workspace|forecast-math|dashboard)\.js$|\/(template_source\.cjs|test_(audit_20261011|audit_20261023|small_daily_reference)\.py)$/m.test(changed);
    verify(sha, checkCalculations, checkReport, checkUI);
    checked.add(sha);
  }
} catch (error) {
  console.error(error.message);
  console.error('Push stopped. See scripts/generate_html/tests/portal_visual.md');
  process.exitCode = 1;
}
