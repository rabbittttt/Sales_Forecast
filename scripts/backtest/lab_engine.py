"""Bundle the project's actual calculator for an isolated, offline replay document."""
from pathlib import Path
import re

HERE = Path(__file__).parent
TEMPLATES = HERE.parent / 'generate_html' / 'templates'


def _adapt(source, marker, replacement):
    # Fail closed on template changes, like the Playwright instrumentation in workspace.cjs.
    if source.count(marker) != 1:
        raise ValueError('回测工作区模板位置已变化 ' + marker[:60])
    return source.replace(marker, replacement)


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
                    'Math.min((ownDaily.days||actualWeeks.length*7)/(config.blendDays??14),1)')
    source = _adapt(source, 'const smallOrderWorkspace=renderSmallOrderWorkspace(data),steadyWorkspace=renderSteadyWorkspace(data);',
                    "const smallOrderWorkspace=point.includeSmall?renderSmallOrderWorkspace(data):'',steadyWorkspace=point.stage==='steady'?renderSteadyWorkspace(data):'';")
    # Reuse ranks only for identical as-of evidence and task weights. A different
    # reference split reuses the same candidates. Never retain DOM nodes or targets.
    source = _adapt(source, "const rankedForTask=(task,target,limit=historyList.length)=>",
                    "const rankedForTask=(task,target,limit=historyList.length)=>"
                    "window.ranks('launch.'+task,historyList,()=>rankLaunch(task,target,limit));"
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
    math = _adapt(read('forecast-math.js'), '(cumulativeScale+recent/recentShare)/2',
                  'cumulativeScale*mix+(recent/recentShare)*(1-mix)')
    code = (HERE / 'lab_replay.js').read_text(encoding='utf-8')
    code = _adapt(code, '/* @workspace */', source)
    code = _adapt(code, '/* @math */', math)
    return re.sub(r'</script', r'<\\/script', code, flags=re.I)
