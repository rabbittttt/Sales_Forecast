"""Bundle the project's actual calculator for an isolated, offline replay document."""
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess

import study
from backtest_runtime import browser_runtime

HERE = Path(__file__).parent
TEMPLATES = HERE.parent / 'generate_html' / 'templates'


def _adapt(source, marker, replacement):
    # Fail closed on template changes, like the Playwright instrumentation in workspace.cjs.
    if source.count(marker) != 1:
        raise ValueError('回测工作区模板位置已变化 ' + marker[:60])
    return source.replace(marker, replacement)


def _research_rules(source):
    """A uses the formal calculator. Alternate policies exist only inside the report."""
    source = _adapt(source, "const launchPolicy='current';",
                    "const launchPolicy=config.scoring||'current';")
    return _adapt(source, 'hourly?scoreHourly(item,current):scoreResult(item,target,current,task)',
                  "hourly?scoreHourly(item,current):config.scoring==='previous'?"
                  "baseScore(item,target,current):scoreResult(item,target,current,task)")


def bundle():
    def read(name):
        return (TEMPLATES / name).read_text(encoding='utf-8')

    source = re.sub(r'^/\* @include ([\w-]+\.js) \*/$', lambda m: read(m[1]), read('dashboard.js'), flags=re.M)
    if not source.startswith('(async () => {'):
        raise ValueError('无法识别预测工作区入口')
    source = source.replace('(async () => {',
                            'function evaluateWorkspace(document, DATA, input, point, config, groups, window) {', 1)
    source = _adapt(source, 'const DATA = await decompressJson(window.DASHBOARD_DATA_B64);', """
    const location={search:'?sandbox=1',pathname:'/comparison'};
    const localStorage={getItem:key=>key.startsWith('forecast-sandbox-weights:')?JSON.stringify(config.scores||{}):null};
    const sessionStorage=localStorage;
    const requestAnimationFrame=()=>0,setTimeout=()=>0,clearTimeout=()=>{};
    const ResizeObserver=class { observe(){} disconnect(){} };
    const console={info(){},debug(){},log(){},warn(){},error(){}};
    """)
    source = _adapt(source, 'sandboxGroups.set(group,{defaults,labels});',
                    'groups.set(group,{defaults,labels});')
    source = _adapt(source, "weights[0].value = boost ? '80' : '70';", """
    if (automatic && Number.isFinite(config.main) &&
        (card.dataset.lifecycleReference?.startsWith(point.stage+'-') ||
         (point.stage==='launch' && card.dataset.forecastTask))) {
      weights[0].value=config.main;
      weights[1].value=100-config.main;
      return;
    }
    weights[0].value = boost ? '80' : '70';""")
    source = _adapt(source, 'Math.min((ownDaily.days||actualWeeks.length*7)/14,1)',
                    'ownWeight(ownDaily.days,actualWeeks.length,steadyElapsedDays,config.blendWeeks)')
    source = _adapt(source, 'shape=date=>Math.pow(dailyRatio,Math.round((Date.parse(date)-Date.parse(first))/86400000))',
                    'shape=date=>trendShape(ratio,dailyRatio,Math.round((Date.parse(date)-Date.parse(first))/86400000),config.trend)')
    source = _adapt(source, 'const smallOrderWorkspace=renderSmallOrderWorkspace(data),steadyWorkspace=renderSteadyWorkspace(data);',
                    "const smallOrderWorkspace=point.includeSmall?renderSmallOrderWorkspace(data):'',steadyWorkspace=point.stage==='steady'?renderSteadyWorkspace(data):'';")
    source = _research_rules(source)
    # Reuse ranks only for identical as-of evidence and task weights. A different
    # reference split reuses the same candidates. Never retain DOM nodes or targets.
    source = _adapt(source, "const rankedForTask=(task,target,limit=historyList.length)=>",
                    "const rankedForTask=(task,target,limit=historyList.length)=>"
                    "window.ranks('launch.'+task,historyList,()=>rankLaunch(task,target,limit),target);"
                    "const rankLaunch=(task,target,limit)=>")
    source = _adapt(source, "const ranked=(task='progress')=>{",
                    "const ranked=task=>window.ranks('small.'+task,history,()=>rankSmall(task));"
                    "const rankSmall=(task='progress')=>{")
    source = _adapt(source, "const ranked=()=>{",
                    "const ranked=()=>window.ranks('steady',history,rankSteady);const rankSteady=()=>{")
    for name in ('calendarType', 'calendarProfile'):
        source = _adapt(source, f'const {name}=(', f'const {name}=window.memo((a,b)=>_{name}(a,b));const _{name}=(')
    # Skip presentation and inactive stages. No timers, chart rendering, history or drafts.
    for mark in ('function renderForecastReferenceChartV2(root,data,history,scopeCard=null){',
                 'const renderScoreDashboard=target=>{', 'const refreshCardExplanation=(card,target)=>{',
                 'const renderEvidence=(target,stage,forecast)=>{', 'const renderEvidence=(target,actualWeeks=[])=>{'):
        source = _adapt(source, mark, mark+'return;')
    source = _adapt(source, 'bindSmallOrderForecast(root,data,lifecycleContext);bindSteadyForecast(root,data,',
                    """if(point.includeSmall)bindSmallOrderForecast(root,data,lifecycleContext);
                    if(point.stage==='small')return;
                    if(point.stage==='steady')bindSteadyForecast(root,data,""")
    source = _adapt(source, 'targetState:extendedTargetState});',
                    "targetState:extendedTargetState});if(point.stage==='steady')return;")
    source = _adapt(source, "refreshReferences();applySystemSuggestion();update();activateForecastTab(state.forecastView||'result',false);",
                    "refreshReferences();applySystemSuggestion();update();return;")
    source = _adapt(source, 'root._syncParameterResets?.();root._steadyForecastUpdate?.();root._renderImportedForecast?.();',
                    'root._steadyForecastUpdate?.();return;')
    source = _adapt(source, "JSON.parse(root.dataset.forecastConfig||'{}')", "workspaceInput")
    source = _adapt(source.rstrip(), '  init();\n})();', """
    Object.assign(state,{subject:'replay',module:'sales_forecast',forecastCampaign:point.model,forecastStage:point.stage});
    const workspaceInput=linkedForecastData(input);
    if(workspaceInput.target?.name!==point.model)throw Error('回放车型不匹配');
    document.body.innerHTML='<div id="page">'+renderForecastWorkspaceV2(workspaceInput,false)+'</div>';
    for(const field of document.querySelectorAll('[data-bridge-stage="'+point.stage+'"] [data-bridge-control]')){
      const value=config.calendar?.[field.dataset.bridgeControl];
      if(Number.isFinite(value))field.value=value;
    }
    bindForecastWorkspaceV2();
    return document.querySelector('.forecast-workspace');
    }""")
    math = _adapt(read('forecast-math.js'), 'startHour,cumulativeWeight=.5}', 'startHour,cumulativeWeight=mix}')
    code = (HERE / 'lab_replay.js').read_text(encoding='utf-8')
    code = _adapt(code, '/* @workspace */', source)
    code = _adapt(code, '/* @math */', math)
    return re.sub(r'</script', r'<\\/script', code, flags=re.I)


def _run_checks(inputs, points):
    node, env = browser_runtime()
    # Never serialize the whole compressed pool into one Node or CDP string.
    source = dict(calculator=bundle(), inputs=dict(key=inputs['key'], points=inputs['points']),
                  directory=inputs['directory'], chunkSize=inputs['chunkSize'], points=points)
    result = subprocess.run([node, str(HERE / 'verify.js')], input=study.json_text(source),
                            text=True, encoding='utf-8', stdout=subprocess.PIPE, env=env, check=True)
    return json.loads(result.stdout)


def verify(inputs, rows):
    # Send only masked inputs and identifiers. Neither labels of success nor
    # realized outcomes cross into the calculator. Compare again on cache hits.
    points = {}
    for r in rows:
        if not r.get('skip'):
            key = (r['stage'], r['activity'], r['asOf'], r['cutoff'], r.get('hourEnd'))
            points.setdefault(key, {field: r[field] for field in
                ('stage', 'activity', 'model', 'asOf', 'cutoff', 'hourEnd', 'preOpen') if field in r})
    if not points:
        return
    ordered = sorted(points, key=study.json_text)
    work = [points[k] for k in ordered]
    # A new order batch need not invalidate unchanged historical calculator inputs.
    # Keep a single rolling set of checks, indexed by content, never by actuals.
    from lab_inputs import snapshot_key
    version = study.version()
    path = study.STORE / 'comparison' / 'latest-checks.json'
    previous = {}
    if path.is_file():
        try:
            saved = json.loads(path.read_bytes())
            if isinstance(saved, dict):
                previous = saved
        except (ValueError, OSError):
            pass
    keys, pending = [], {}
    for point in work:
        label = snapshot_key(point['cutoff'], point.get('hourEnd'))
        snapshot = inputs['fingerprints'][label] if 'fingerprints' in inputs else inputs['key']
        key = sha256(study.json_text([version, snapshot, point]).encode()).hexdigest()
        keys.append(key)
        if not isinstance(previous.get(key), dict) or previous[key].get('failure'):
            pending[key] = point
    print(f'方案 A 共 {len(work)} 个时点，复用 {len(work) - len(pending)} 个，待核对 {len(pending)} 个', flush=True)
    if pending:
        checked = _run_checks(inputs, list(pending.values()))
        if len(checked) != len(pending) or not all(isinstance(entry, dict) for entry in checked):
            raise ValueError('方案 A 核对结果不完整')
        previous.update(zip(pending, checked))
    values = [previous[key] for key in keys]
    if all(value.get('failure') for value in values):
        raise ValueError(values[0]['failure'])
    if pending:
        study.atomic(path, dict(zip(keys, values)))
    entries = dict(zip(ordered, values))
    for row in rows:
        if row.get('skip'):
            continue
        entry = entries[row['stage'], row['activity'], row['asOf'], row['cutoff'], row.get('hourEnd')]
        metric = row['method'] + '/' + row['metric']
        baseline = entry.get(metric)
        row['baseline'] = baseline
        row.pop('mismatch', None)
        row.pop('referenceKey', None)
        reference = entry.get('references', {}).get(metric)
        if reference:
            row['referenceKey'] = reference
        if metric not in entry or baseline != row['prediction']:
            row['mismatch'] = True
            row['check'] = entry.get('failure') or '与原回放不一致'
        else:
            row['check'] = '一致'
    print(f"方案 A 已核对 {len(work)} 个时点，差异 {sum(bool(r.get('mismatch')) for r in rows)} 条", flush=True)
