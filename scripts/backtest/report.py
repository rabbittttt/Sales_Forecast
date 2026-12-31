"""Publish reproducible error metrics, paired method comparisons, and unscored cases."""
from pathlib import Path
from collections import defaultdict
import csv
from hashlib import sha256
from html import escape
import json
import re
import tempfile

from backtest_runtime import REPORT


STAGE = {'small': '小订', 'launch': '首销', 'steady': '平销'}
METRIC = {'small_orders': '总小订', 'small_to_big': '小转大', 'direct': '直接大定', 'gross': '总大定', 'lock': '首销期锁单',
          'W1': '起报当周锁单', 'W2': '下周锁单', 'W3': '两周后锁单', 'W4': '三周后锁单', '4W': '四周锁单合计'}


def metrics(rows):
    valid = [r for r in rows if r['status'] == '可评分']
    n = len(valid)
    absolute = sum(abs(r['error']) for r in valid)
    signed = sum(r['error'] for r in valid)
    total = sum(r['actual'] for r in valid)
    return [len(rows), len({r['model'] for r in valid}), n, sum(r['status'] == '未出数' for r in rows),
            sum(r['status'] == '缺实绩' for r in rows), round(absolute / n, 1) if n else None,
            100 * absolute / total if total else None, 100 * signed / total if total else None]


def csv_file(path, header, rows):
    with path.open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.writer(f)
        writer.writerow(header)
        writer.writerows(rows)


CHUNK_SIZE = 64


def write_chunks(out, name, records):
    import study
    for start in range(0, len(records), CHUNK_SIZE):
        path = out / f'{name}-{start // CHUNK_SIZE}.json'
        path.write_text(study.json_text(records[start:start+CHUNK_SIZE]), encoding='utf-8')


def indexed_chunks(out, name, records):
    write_chunks(out, name, list(records.values()))
    return {key: i for i, key in enumerate(records)}


def stage_inputs(out, inputs):
    """Verification and HTTP replay read exactly the same masked snapshots."""
    write_chunks(out, 'pool', inputs['pool'])
    return dict(key=inputs['key'], points=indexed_chunks(out, 'points', inputs['points']))


def compact_data(out, content, index):
    """Index the same immutable results for HTTP. The offline copy stays self-contained."""
    result = dict(stages=STAGE, metrics=METRIC, chunkSize=CHUNK_SIZE,
                  inputs=index, curves=indexed_chunks(out, 'curves', content['curves']))
    keep = set(('id stage brand model label day metric asOf cutoff start end activity method prediction actual '
                'error pending settled status skip mismatch check baseline reason hourEnd hours preOpen '
                'periodStart periodEnd params source stamp unexplained referenceKey').split())
    details = []
    for name in ('rows', 'archived'):
        result[name] = []
        for row in content[name]:
            result[name].append(dict({k:v for k,v in row.items() if k in keep}, chunkIndex=len(details)))
            details.append(row)
    write_chunks(out, 'details', details)
    return result


def publish(out, rows, edition, days, pool=None):
    from selection import summarize
    from selection import original
    import study
    rows = [r for r in rows if original(r)]
    import lab_inputs
    signature = edition.signature
    with study.timed('整理方案输入'):
        inputs = lab_inputs.build(edition, rows, pool)
        index = stage_inputs(out, inputs)
    from lab_engine import verify
    with study.timed('方案 A 核对'):
        verify(dict(index, directory=str(out.resolve()), chunkSize=CHUNK_SIZE,
                    fingerprints=lab_inputs.fingerprints(inputs)), rows)
    curves = lab_inputs.actual_curves(edition, rows)
    parameters = {'testBatch': study.test_batch(signature)}
    import intervals
    intervals.annotate(rows)
    import attribution
    from records import archived_rows, assign_ids
    with study.timed('历史留档回放'):
        archived = archived_rows(rows, through=edition.snapshot_at)
    detail_rows = [*archived, *rows]
    # Attach final reservation counts only after all replay calculations.
    settled_small = {}
    for r in detail_rows:
        if r.get('smallEstimated') and r['model'] in edition.masters and not r.get('pending'):
            if r['model'] not in settled_small:
                settled_small[r['model']] = edition.terminal(r['model'], 'small_orders')
            r['settledSmallTotal'] = settled_small[r['model']]
    assign_ids(detail_rows)
    attribution.annotate(detail_rows)
    rows.sort(key=lambda r: (r['stage'], r['model'], r['cutoff'], r.get('hourEnd') or 0, r['label'], r['method'], r['metric']))
    detail = {'stage':'阶段', 'model':'车型或活动', 'label':'判定时点', 'day':'阶段日序','week':'平销起报周序', 'asOf':'计算业务日期', 'cutoff':'观测截止日期',
              'hourEnd':'含截至小时', 'hourBasis':'分时口径', 'method':'预测方法', 'metric':'指标', 'periodStart':'验真开始',
              'periodEnd':'验真结束', 'prediction':'预测量', 'actual':'实际量', 'error':'预测减实际', 'status':'状态', 'reason':'原因',
              'direct_share':'直接大定占比', 'baseline':'方案A复算量', 'check':'方案A核对',
              'conversion':'小订转化率', 'path':'生效的平销趋势来源', 'ownWeight':'自身权重', 'weeklyRatio':'周倍率',
              'blind':'盲订标签', 'progressRefs':'小订进度参考', 'hourlyRefs':'小订分时参考', 'conversion_refs':'转化率参考',
              'direct_share_refs':'占比参考', 'references':'平销参考'}
    detail.update(activity='活动标识', source='回放来源', batch='输入批次', params='参数版本', settled='结算日期',
                  observed='已知累计', pending='待结算', brand='品牌', start='活动开始日')
    detail.update(lower='80%下界',upper='80%上界',width='区间宽度',hit='留出命中',historyN='历史活动数',
                  historyMAE='历史MAE',historyWAPE='历史WAPE',intervalReason='区间状态')
    detail.update(smallTotal='报数时总小订', settledSmallTotal='已结算总小订', intradayEstimate='含盘中估算')
    detail.update(id='记录ID',stamp='留档时间',steps='替换明细',unexplained='未解释差额',
                  signals='可见信号',similar='相似记录ID',refs='参考及权重')
    def detail_value(r, key):
        value = r.get(key)
        if key == 'day' and r['stage'] == 'steady': return ''
        if key == 'stage': return STAGE[value]
        if key == 'metric': return METRIC[value]
        if isinstance(value, (dict,list)) and key in ('steps','refs'): return json.dumps(value, ensure_ascii=False)
        if isinstance(value, list): return ' / '.join(str(item) for item in value)
        return value
    csv_file(out / '回测明细.csv', detail.values(), ([detail_value(r, k) for k in detail] for r in detail_rows))

    groups, paired = defaultdict(list), defaultdict(list)
    for r in rows:
        if r.get('mismatch'):
            continue
        groups[(r['stage'], r['label'], r['method'], r['metric'], '全部')].append(r)
        if r['stage'] == 'launch' and r['method'] in {'参数法','进度法'}:
            paired[r['model'], r['label'], r['cutoff'], r['metric']].append(r)
    for rs in paired.values():
        if len(rs) == 2 and all(r['status'] == '可评分' for r in rs):
            for r in rs:
                groups[('launch', r['label'], r['method'], r['metric'], '两法共同可评分')].append(r)
    header = ['阶段', '判定时点', '方法', '指标', '样本口径', '尝试数', '评分车型数', '评分数', '未出数', '缺实绩', 'MAE（单）', 'WAPE（%）', '有向偏差（%）']
    sums = [[STAGE[s], label, method, METRIC[m], scope, *metrics(g)] for (s, label, method, m, scope), g in groups.items()]
    csv_file(out / '分时点汇总.csv', header, sums)

    metadata = json.dumps(signature, ensure_ascii=False, default=str) if not isinstance(signature,str) else signature
    summary = summarize(rows)
    if summary:
        csv_file(out / '方法对比.csv', list(summary[0]), ([item.get(k) for k in summary[0]] for item in summary))
    content = {'tuning':parameters, 'archived':archived, 'curves':curves, 'rows':rows, 'summary':summary, 'stages':STAGE, 'metrics':METRIC}
    # Keep the offline file self-contained without asking the browser to
    # materialize the entire base64 pool as a single DOM / JSON string.
    pool_count = (len(inputs['pool']) + CHUNK_SIZE - 1) // CHUNK_SIZE
    content['inputs'] = dict(key=inputs['key'], points=inputs['points'], poolChunkSize=CHUNK_SIZE, poolChunks=pool_count)
    payload = study.json_text(content).replace('<', r'\u003c')
    meta = (f"数据判定日 {edition.as_of.isoformat()}　·　实绩截至 {edition.cutoff}　·　现有汇总回算"
            f"　·　收盘日序 {escape(days)}　·　平销按锁单验真，不代表交付")
    if parameters['testBatch']:
        meta += '　·　测试数据'
    appendix = f"""<details><summary>口径与样本</summary>
    {BASIS}
    <code>{escape(metadata)} · {escape(str(rows[0].get('params','')) if rows else '')}</code></details>
    <p><a href="方法对比.csv">方法对比</a>　<a href="分时点汇总.csv">分时点汇总</a>　<a href="回测明细.csv">回测明细</a></p>"""
    chunks = ((out / f'pool-{part}.json').read_bytes() for part in range(pool_count))
    write_offline(out / '回测报告.html', render_view(meta, appendix, payload), chunks)
    compact = study.json_text(compact_data(out, content, index)).replace('<', r'\u003c')
    (out / 'online.html').write_text(render_view(meta, appendix, compact), encoding='utf-8')


BASIS = """<p>活动日程按当前配置重建，历史补录、人工改参和延期版本不可恢复。开订前和首销前截至前一日收盘。开始时刻缺失时，分时从首笔正数所在小时起算。未收官的活动不计入已结算样本。</p>
    <p>单次准确率为 1 减去绝对偏差与实绩之比，最低为 0%。实绩为零时只计台数偏差。净偏差为预测减实绩之和，正数为高估，负数为低估。WAPE 为绝对偏差总和除以实绩总和，实绩合计为零时留空。</p>
    <p>平销从开始日到首个周日为 W1，之后每周一递增。起报当周含开周短周。销量加权准确率为 1 减 WAPE，总量准确率为 1 减去净偏差绝对值与实绩合计之比。两项均以 0% 为下限。实绩合计为零时两项准确率均留空。多方案默认取所有启用方案均出数的已结算活动。关闭同样本后，B、C 各自与 A 配对。日、周销量曲线固定同一起报时点，终局预测变化按各次起报比较。改善按各活动的绝对偏差比较，近期取结算日期最近的 5 个共同活动。稳定性逐个剔除活动后比较 WAPE。</p>\n    <p>出数覆盖按有实绩的记录计算。共同样本要求同一时点各方法同时有数。留档按发布时的默认状态复现，可能早于收盘，仅列入逐活动明细。</p>
    <p>改善和稳定性只统计所选品牌、年度及车型内的活动。关键时点联合每场计一次。全系借力只使用首次验证起报前已结算的其他活动拟合，借用样本不计入范围内训练和验证场数。品牌影响以百分点展示，范围外结果仅作对照。合并保留其他参数后重新试算，未经独立验证。</p>
    <p>参考车反推在训练集逐组试选主辅车，按预测误差学习评分权重。每组超过 30 个可选组合时分步搜索。事后优选只作训练对照，候选与留出验证均由权重自动选车。直接调权使用最多两轮局部搜索。平销滚动参数按不重叠的 4 周窗口验证。销量加权比较总台数绝对误差，各场平权比较场均误差率。正式通过需范围内至少 5 个训练、3 个独立验证样本，逐一剔除仍有改善。样本不足时仅供试算。</p>
    <p>年度按小订或首销活动开始日划分，平销按目标周首日划分，四周合计归入窗口开始年。每个时点单独统计，按同一目标和方法每活动计一次。各时点的可比活动可能不同。品牌缺失单独列出并计入全系。较 A 变化按同批销量加权准确率计算，单位为百分点。</p>"""


DATA_TAG = '<script type="application/json" id="study-data">'
POOL_TAG = b'<script type="application/json" id="pool-'


def write_offline(path, html, chunks):
    """Keep each pool block independently readable, even on a file:// page."""
    before, after = html.split(DATA_TAG, 1)
    with path.open('wb') as handle:
        handle.write(before.encode('utf-8'))
        for part, chunk in enumerate(chunks):
            handle.write(POOL_TAG + str(part).encode() + b'">')
            handle.write(chunk.replace(b'<', b'\\u003c'))
            handle.write(b'</script>\n')
        handle.write((DATA_TAG + after).encode('utf-8'))


def read_shell(path):
    """Strip the inline pool for view refresh, preserving its bytes and order."""
    digest = sha256()
    chunks = []
    shell = bytearray()
    with path.open('rb') as source:
        for line in source:
            digest.update(line)
            block = line.strip()
            if not block.startswith(POOL_TAG):
                shell.extend(line)
                continue
            prefix = POOL_TAG + str(len(chunks)).encode() + b'">'
            if not block.startswith(prefix) or not block.endswith(b'</script>'):
                raise ValueError('回测输入分块格式不兼容，未覆盖原报告')
            start = source.tell() - len(line.lstrip()) + len(prefix)
            chunks.append((start, len(block) - len(prefix) - len(b'</script>')))
    return shell.decode('utf-8'), chunks, digest.digest()


def research_calculator():
    """Expose the existing selectors only on detached training mounts.

    This is a view extension. Ordinary A/B/C replay still uses the cached
    ranking path. Inspection needs the full eligible pool and score parts.
    """
    from lab_engine import bundle, _adapt
    code = _adapt(bundle(), 'async function calculate(row,config){',
                  'async function calculate(row,config,probe=null){')
    code = _adapt(code, 'ranks:ranker(row,config,includeSmall),',
                  'probe,ranks:probe?((_task,_history,compute)=>compute()):ranker(row,config,includeSmall),')
    code = _adapt(code, 'return extract(root,point);',
                  'return probe?{tasks:probe,read:()=>extract(root,point)}:extract(root,point);')
    code = _adapt(code, 'return {calculate,schemas};',
                  'return {calculate,schemas,inspect:(row,config)=>calculate(row,config,{})};')

    small = "syncReferenceWeights(root, target, group.selects[0].closest('.forecast-ref-card'), rows, itemKey);"
    code = _adapt(code, small, small + """
      if(window.probe && (task==='progress'||task==='hourly')){
        window.probe[task==='progress'?'small':'small.hourly']=()=>ReferenceSearch.selector(
          rows,group.selects,itemKey,()=>{
            if(task==='progress')enforceDistinctRefs();
            """ + small + """
            update();
          },item=>task==='hourly'?window.ForecastMath.hourlyDistance(item,hourlyContext().startHour):0);
      }
    """)
    steady = "syncReferenceWeights(root, target, selects[0].closest('.forecast-ref-card'), rows, itemKey);"
    code = _adapt(code, steady, steady + """
      if(window.probe)window.probe.steady=()=>ReferenceSearch.selector(rows,selects,itemKey,()=>{
        """ + steady + """
        update();
      });
    """)
    # Both scenarios (including extensions and bridge checks) are now final.
    # Repeated training trials do not need DOM updates for the result panels.
    summary = "setScenarioValues('progress',scenarios.progress,lockRate,"
    code = _adapt(code, summary, """
      if(window.probe){root._forecastComparison={name:target.name,scenarios};return;}
    """ + summary)
    marker = 'refreshReferences();applySystemSuggestion();update();return;'
    return _adapt(code, marker, """
      refreshReferences();applySystemSuggestion();update();
      if(window.probe)for(const card of root.querySelectorAll('[data-forecast-task]')){
        const task=card.dataset.forecastTask;
        window.probe['launch.'+task]=()=>{
          const target=targetState(),rows=rankedForTask(task,target);
          const hours=(actualForTarget(target)?.hourly_days||[]).find(row=>row.date===target.launchDate)?.hours||[];
          const start=task==='hourly'?window.ForecastMath.releaseHourForTarget(target,'launch',hours):null;
          return ReferenceSearch.selector(rows,[...card.querySelectorAll('[data-forecast-ref]')],item=>item.model,()=>{
            syncReferenceWeights(root,target,card,rows);
            applySystemSuggestion();
            update();
          },item=>task==='hourly'?window.ForecastMath.hourlyDistance(window.ForecastMath.launchHourlyItem(item),start):0);
        };
      }
      return;
    """)


def render_view(meta, appendix, payload, legacy_brands=None):
    """Render only presentation around an already computed report."""
    from study import ORIGINAL
    import study
    meta = meta.replace('收盘日序 all', '全周期逐日收盘 · 平销逐周起报')
    source = Path(__file__).parent
    brand_map = study.json_text(legacy_brands or {}).replace('<', r'\u003c')
    return f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="{VIEW_META}" content="{view_version()}"><title>预测研究 · 整体回测</title>
    <meta name="viewport" content="width=device-width,initial-scale=1"><style>{(source/'report.css').read_text(encoding='utf-8')}{(source/'car_insights.css').read_text(encoding='utf-8')}{(source/'saved_plans.css').read_text(encoding='utf-8')}</style></head>
    <body class="report-page"><h1>预测研究</h1>
    <div class="report-toolbar">
      <nav id="stage-tabs" aria-label="预测阶段"></nav>
      <div class="mobile-filter-bar"><button type="button" id="filterToggle" aria-expanded="false" aria-controls="filters"><span id="filterSummary"></span><em class="filter-toggle-caret">展开筛选</em></button></div>
      <section id="filters">
        <label hidden>阶段<select id="stage"></select></label><label>目标<select id="metric"></select></label>
        <label>方法<select id="method"></select></label><label>时点范围<select id="point"></select></label>
        <label>年度<select id="year"></select></label><label>品牌<select id="brand"></select></label>
        <label>车型或活动<select id="model"></select></label>
      </section>
      <div class="report-status"><strong>预测准确率</strong><p class="report-meta">{meta}</p><button type="button" id="basisToggle" class="basis-trigger" hidden>ⓘ 口径说明</button></div>
    </div>
    <main id="results"></main>
    <details id="case-list"><summary>逐活动明细</summary>
      <div id="case-filters"><label>偏差方向<select id="direction"><option value="">全部</option><option value="低准确">低准确（&lt;50%）</option><option>高估</option><option>低估</option><option>准确</option><option value="正常">正常（±10% 内）</option><option>未出数</option><option>待结算</option><option>缺实绩</option><option>核对异常</option></select></label>
      <label>绝对偏差下限（台）<input type="number" id="minimum" min="0" placeholder="不限"></label>
      <label>记录来源<select id="source"><option value="">全部来源</option><option>当日留档</option><option>现有汇总回算</option></select></label></div>
      <div id="case-table"></div>
    </details>
    <dialog id="detail"></dialog>
    <dialog id="parameters" aria-labelledby="editTitle"></dialog>
    <dialog id="basisDialog" aria-label="口径与样本说明"></dialog>
    {appendix}
    {DATA_TAG}{payload}</script>
    <script>{research_calculator()}</script>
    <script>{(source/'reference_search.js').read_text(encoding='utf-8')}</script>
    <script>{(source/'car_insights.js').read_text(encoding='utf-8')}</script>
    <script>{(source/'weight_search.js').read_text(encoding='utf-8')}</script>
    <script>{(source/'saved_plans.js').read_text(encoding='utf-8')}</script>
    <script>{(source/'plan_storage.js').read_text(encoding='utf-8')}</script>
    <script>{(source/'comparison.js').read_text(encoding='utf-8')}</script>
    <script>{(source/'portfolio.js').read_text(encoding='utf-8')}</script>
    <script>const engineVersion={json.dumps(study.version())};\n    const production={json.dumps(ORIGINAL, ensure_ascii=False)};
    const legacyBrands={brand_map};
    {(source/'report.js').read_text(encoding='utf-8')}</script></body></html>"""


VIEW_META = 'forecast-report-view'
VIEW_FILES = (
    'report.py', 'report.css', 'car_insights.css', 'saved_plans.css',
    'car_insights.js', 'weight_search.js', 'reference_search.js', 'saved_plans.js', 'plan_storage.js',
    'comparison.js', 'portfolio.js', 'report.js', 'lab_engine.py', 'lab_replay.js',
)


def view_version() -> str:
    """Digest of all embedded report UI/search assets and engine version."""
    import study
    source = Path(__file__).parent
    files_hash = study.digest([source / name for name in VIEW_FILES])
    return sha256((files_hash + ':' + study.version()).encode('utf-8')).hexdigest()[:16]


def read_view_version(path: Path) -> str | None:
    """Read the embedded view digest from the report head without loading payloads."""
    try:
        with path.open('rb') as handle:
            header = handle.read(4096).decode('utf-8', errors='ignore')
    except OSError:
        return None
    match = re.search(rf'<meta name="{VIEW_META}" content="([0-9a-f]+)">', header)
    return match[1] if match else None


def ensure_view_current(report_path: Path | None = None) -> bool:
    """Refresh an existing report shell if presentation or search assets changed."""
    target = report_path or REPORT
    if not target.is_file():
        return False
    expected = view_version()
    if read_view_version(target) == expected:
        return False
    from core.build_lock import file_lock
    with file_lock(target.parent / '.backtest-stage.lock'):
        if not target.is_file() or read_view_version(target) == expected:
            return False
        refresh_view(target)
        return True


def refresh_view(report_path: Path | None = None):
    """Rebuild the private index only. Its batch links and model outputs stay frozen."""
    target = report_path or REPORT
    if target.resolve(strict=True) != target:
        raise ValueError('回测报告路径重定向，已停止刷新')
    original, chunks, fingerprint = read_shell(target)
    front, marker, rest = original.partition(DATA_TAG)
    payload, closing, _ = rest.partition('</script>')
    header, details, content = front.partition('<details><summary>口径与样本</summary>')
    meta = re.search(r'<p class="(?:muted|report-meta)">(数据判定日 [^<]+)</p>', header)
    appendix = (details + content).rstrip()
    batch = re.search(r'href="(批次/\d{8}-\d{6}-[0-9a-f]{8}/)方法对比\.csv"', appendix)
    if (not marker or not closing or '<' in payload or not details or not meta or not batch
            or re.findall(r'href="([^"]*)"', appendix) !=
            [batch[1] + name + '.csv' for name in ('方法对比', '分时点汇总', '回测明细')]):
        raise ValueError('报告格式或批次链接不兼容，未覆盖原报告')
    data = json.loads(payload)
    if (not isinstance(data, dict)
            or not all(isinstance(data.get(k), list) for k in ('archived', 'rows', 'summary'))
            or not all(isinstance(data.get(k), dict) for k in ('stages', 'metrics'))
            or not (isinstance(data.get('timing'), dict) or isinstance(data.get('inputs'), dict))):
        raise ValueError('回测数据结构不兼容，未覆盖原报告')
    if len(chunks) != (data.get('inputs') or {}).get('poolChunks', 0):
        raise ValueError('回测输入分块不完整，未覆盖原报告')
    # A view-only refresh keeps the original JSON and CSV bytes. Older batches
    # have no brand field, so recognize known names without joining today's configuration.
    from modules.sales_forecast import _brand
    legacy = {r['model'] for r in data['rows'] if 'brand' not in r and r.get('model')}
    legacy_brands = {name: _brand(name) for name in sorted(legacy)}
    if '<code>' in appendix:
        # Keep the immutable payload and links, but retire the old decision notes and tables.
        appendix = re.sub(r'(<summary>口径与样本</summary>).*?<code>', r'\1\n    ' + BASIS + '\n    <code>',
                          appendix, count=1, flags=re.S)
        appendix = re.sub(r'<details><summary>原分时点汇总与敏感度</summary>.*?</details>\s*',
                          '', appendix, count=1, flags=re.S)
    # Refresh the HTTP shell as well, retaining its frozen chunk indices.
    online = target.parent / batch[1] / 'online.html'
    compact = None
    if online.resolve() == online and online.is_file() and isinstance(data.get('inputs'), dict):
        shell = online.read_text(encoding='utf-8')
        _, marker, script = shell.partition(DATA_TAG)
        compact, closing, _ = script.partition('</script>')
        if not marker or not closing or '<' in compact or not json.loads(compact).get('chunkSize'):
            raise ValueError('动态回测数据结构不兼容，未覆盖原报告')
    del data, rest
    html = render_view(meta[1], appendix, payload, legacy_brands)
    stamp = re.search(r'<!--forecast-run [^ ]+ -->', header)
    if stamp:
        html = html.replace('<head>', '<head>' + stamp[0], 1)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as handle:
        temporary = Path(handle.name)
    try:
        if chunks:
            with target.open('rb') as source:
                def blocks():
                    for start, length in chunks:
                        source.seek(start)
                        yield source.read(length)
                write_offline(temporary, html, blocks())
        else:
            temporary.write_bytes(html.encode('utf-8'))
        current = sha256()
        with target.open('rb') as source:
            for block in iter(lambda: source.read(1024 * 1024), b''):
                current.update(block)
        if current.digest() != fingerprint:
            raise ValueError('报告已由其他任务更新，请重试')
        if compact:
            dynamic_html = render_view(meta[1], appendix, compact, legacy_brands)
            if stamp:
                dynamic_html = dynamic_html.replace('<head>', '<head>' + stamp[0], 1)
            with tempfile.NamedTemporaryFile(dir=online.parent, delete=False) as part:
                part.write(dynamic_html.encode('utf-8'))
            Path(part.name).replace(online)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description='仅刷新当前已发布的历史预测回测报告样式与交互')
    parser.add_argument('--refresh-view', action='store_true', required=True)
    parser.parse_args()
    try:
        refresh_view()
    except (ValueError, OSError) as error:
        parser.error(str(error))
    print('已刷新历史预测回测报告，保留原批次及全部回测数据')
