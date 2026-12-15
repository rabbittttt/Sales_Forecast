"""Publish reproducible error metrics, paired method comparisons, and unscored cases."""
from pathlib import Path
from collections import Counter, defaultdict
import csv
from html import escape
import json
import re
import tempfile
from statistics import median

from backtest_runtime import REPORT


STAGE = {'small': '小订', 'launch': '首销', 'steady': '平销'}
METRIC = {'small_orders': '总小订', 'small_to_big': '小转大', 'direct': '直接大定', 'gross': '总大定',
          'W1': '第1周锁单', 'W2': '第2周锁单', 'W3': '第3周锁单', 'W4': '第4周锁单', '4W': '四周锁单'}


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


def table(head, rows):
    def cell(value):
        return escape('—' if value is None else str(value))
    return ('<table><thead><tr>' + ''.join('<th>' + cell(v) + '</th>' for v in head) + '</tr></thead><tbody>'
            + ''.join('<tr>' + ''.join('<td>' + cell(v) + '</td>' for v in row) + '</tr>' for row in rows) + '</tbody></table>')


def publish(out, rows, as_of, signature, days):
    from selection import summarize
    import tuning
    import study
    parameters = tuning.report(rows, as_of)
    parameters['testBatch'] = study.test_batch(signature)
    import intervals
    intervals.annotate(rows)
    temporal = intervals.timing(rows)
    import attribution
    from records import archived_rows, assign_ids
    archived = archived_rows(rows)
    detail_rows = [*archived, *rows]
    assign_ids(detail_rows)
    attribution.annotate(detail_rows)
    rows.sort(key=lambda r: (r['stage'], r['model'], r['cutoff'], r.get('hourEnd') or 0, r['label'], r['method'], r['metric']))
    detail = {'stage':'阶段', 'model':'车型或活动', 'label':'判定时点', 'day':'阶段日序', 'asOf':'计算业务日期', 'cutoff':'观测截止日期',
              'hourEnd':'含截至小时', 'hourBasis':'分时口径', 'method':'预测方法', 'metric':'指标', 'periodStart':'验真开始',
              'periodEnd':'验真结束', 'prediction':'预测量', 'actual':'实际量', 'error':'预测减实际', 'status':'状态', 'reason':'原因',
              'direct_share':'直接大定占比', 'gross_minus_5pp':'占比下调5个百分点总大定', 'gross_plus_5pp':'占比上调5个百分点总大定',
              'conversion':'小订转化率', 'path':'生效的平销趋势来源', 'ownWeight':'自身权重', 'weeklyRatio':'周倍率',
              'blind':'盲订标签', 'progressRefs':'小订进度参考', 'hourlyRefs':'小订分时参考', 'conversion_refs':'转化率参考',
              'direct_share_refs':'占比参考', 'references':'平销参考'}
    detail.update(activity='活动标识', source='回放来源', batch='输入批次', params='参数版本', settled='结算日期',
                  baseline='基准', basePrediction='基准预测', selected='择优方法', support='历史样本', decision='选择依据',
                  observed='已知累计', ratio='典型完成率', ratioN='典型样本数', rate='日均锁单', pending='待结算')
    detail.update(lower='80%下界',upper='80%上界',width='区间宽度',hit='留出命中',historyN='历史活动数',
                  historyMAE='历史MAE',historyWAPE='历史WAPE',intervalReason='区间状态')
    detail.update(id='记录ID',stamp='留档时间',steps='替换明细',unexplained='未解释差额',
                  signals='可见信号',similar='相似记录ID',refs='参考及权重')
    def detail_value(r, key):
        value = r.get(key)
        if key == 'stage': return STAGE[value]
        if key == 'metric': return METRIC[value]
        if isinstance(value, (dict,list)) and key in ('steps','refs'): return json.dumps(value, ensure_ascii=False)
        if isinstance(value, list): return ' / '.join(str(item) for item in value)
        return value
    csv_file(out / '回测明细.csv', detail.values(), ([detail_value(r, k) for k in detail] for r in detail_rows))

    groups, paired = defaultdict(list), defaultdict(list)
    for r in rows:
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

    sections = []
    for stage in ['small', 'launch', 'steady']:
        stage_rows = [r for r in rows if r['stage'] == stage]
        if not stage_rows: continue
        table_rows = []
        for r in sums:
            if r[0] != STAGE[stage] or r[4] != '全部': continue
            if stage != 'steady' and r[1] not in {'D1 +1h','D1 +3h','D1 +6h','D1 09:59','D1 11:59','D1 17:59','D1 收盘','D3 收盘','D7 收盘','D14 收盘'}: continue
            table_rows.append([r[1], r[2], r[3], *r[6:11], *(f'{v:.1f}%' if v is not None else None for v in r[11:])])
        def order(r):
            seq = ['D1 +1h','D1 +3h','D1 +6h','D1 09:59','D1 11:59','D1 17:59','D1 收盘','D3 收盘','D7 收盘','D14 收盘','起始日','周一滚动']
            return (seq.index(r[0]) if r[0] in seq else len(seq),r[1],list(METRIC.values()).index(r[2]))
        sections += [f'<h2>{STAGE[stage]}</h2>', table(['时点','方法','指标','评分车型','评分数','未出数','缺实绩','MAE（单）','WAPE','有向偏差'],sorted(table_rows,key=order))]
    def pick(stage, method, metric):
        return [r for r in rows if r['stage']==stage and r['method']==method and r['metric']==metric and r['status']=='可评分']
    # One first-day estimate per campaign avoids long campaigns dominating the sensitivity summary.
    launch = [r for r in pick('launch','参数法','gross') if r['label']=='D1 收盘' and r['prediction']>0
              and all(r.get(k) is not None for k in ('gross_minus_5pp','gross_plus_5pp'))]
    if launch:
        delta = [median((r[k] / r['prediction'] - 1) * 100 for r in launch) for k in ('gross_minus_5pp','gross_plus_5pp')]
        sections.append(f'<h2>直接大定占比敏感度</h2><p>在 {len(launch)} 个 D1 收盘可进行双向情景计算的活动中，占比下调和上调 5 个百分点后，总大定相对各自基准的变动中位数分别为 {delta[0]:+.1f}% 和 {delta[1]:+.1f}%。两个场景使用相同的已观测下限。该范围是参数情景。</p>')
    steady_origins = defaultdict(list)
    for row in rows:
        if row['stage'] == 'steady' and row['method']=='滚动平销':
            steady_origins[row['model'], row['asOf']].append(row)
    if steady_origins:
        verified, paths, blocked = 0, Counter(), Counter()
        for origin_rows in steady_origins.values():
            if not any(r['actual'] is not None for r in origin_rows):
                continue
            verified += 1
            scored = next((r for r in origin_rows if r['status'] == '可评分'), None)
            if scored is not None:
                paths[scored.get('path')] += 1
                continue
            reasons = []
            for r in origin_rows:
                if r['status'] != '未出数':
                    continue
                reason = r['reason']
                if any(text in reason for text in ('交车锁单尚未更新', '已结束日交车锁单缺失', '真实交车锁单，无法以前一天')):
                    reason = '平销开始以来的逐日真实交车锁单不完整'
                if reason not in reasons:
                    reasons.append(reason)
            blocked[' / '.join(reasons) or '没有可评分的预测'] += 1
        sections.append('<h2>平销趋势与预测覆盖</h2>')
        sections.append(f'<p>共 {len(steady_origins)} 个车型起报时点，其中 {verified} 个至少有一个可验区间，'
                        f'{sum(paths.values())} 个在相同区间同时有实绩和预测。每个车型、起报日组合只计一次。</p>')
        names = {'own_steady':'本车趋势','reference_weeks':'参考车同龄周趋势','launch_fallback':'首销走势回退'}
        sections.append(table(['生效趋势来源', '有实绩可验的起报时点数'], [(v, paths[k]) for k, v in names.items()]))
        if blocked:
            sections.append(table(['有实绩但未出预测的原因', '起报时点数'], blocked.most_common()))
        if not paths['launch_fallback']:
            sections.append('<p>本批次缺少首销趋势回退生效且有对应实绩的预测，无法比较逐周减弱该趋势前后的误差。</p>')
    metadata = json.dumps(signature, ensure_ascii=False, default=str) if not isinstance(signature,str) else signature
    summary = summarize(rows)
    steady_pairs = summarize([r for r in rows if r['stage']=='steady' and r['method'] in ('最近完整周','近四周日均')])
    if summary:
        csv_file(out / '方法对比.csv', list(summary[0]), ([item.get(k) for k in summary[0]] for item in summary))
    content = {'tuning':parameters, 'archived':archived, 'timing':temporal, 'rows':rows, 'steadyPairs':steady_pairs, 'summary':summary, 'stages':STAGE, 'metrics':METRIC}
    payload = json.dumps(content, ensure_ascii=False, allow_nan=False, separators=(',', ':')).replace('<', r'\u003c')
    meta = f"数据判定日 {escape(as_of)}　·　现有汇总回算　·　收盘日序 {escape(days)}　·　平销按锁单验真，不代表交付"
    if parameters['testBatch']:
        meta += '　·　测试数据'
    appendix = f"""<details><summary>口径与样本</summary>
    <p>活动日程按当前配置重建，历史补录、人工改参和延期版本不可恢复。开订时刻缺失时，+1h、+3h 从首笔正数所在小时起算。未收官不作为已结算样本。</p>
    <p>出数覆盖按有实绩的记录计算。共同样本要求各方法同时有数，配对只要求该方法和基准有数。MAE 为平均绝对偏差，WAPE 为绝对偏差总和除以实绩总和，净偏差为预测减实绩之和。实绩总和为零时不报百分比。</p>
    <p>留档按发布时的默认状态复现，同日发布时刻可能早于收盘。留档单独列入逐活动明细，不混入回算指标。各阶段采用小订预测、进度法、滚动平销为基准。只在更早结算的活动中训练和留出，各至少 3 个活动，两段 WAPE 均下降至少 2 个百分点且过半活动改善才切换。手工参数未参与。</p>
    <code>{escape(metadata)} · {escape(str(rows[0].get('params','')) if rows else '')}</code></details>
    <details><summary>原分时点汇总与敏感度</summary>{''.join(sections)}</details>
    <p><a href="方法对比.csv">方法对比</a>　<a href="分时点汇总.csv">分时点汇总</a>　<a href="回测明细.csv">回测明细</a></p>"""
    (out / '回测报告.html').write_text(render_view(meta, appendix, payload), encoding='utf-8')


DATA_TAG = '<script type="application/json" id="study-data">'


def render_view(meta, appendix, payload):
    """Render only presentation around an already computed report."""
    source = Path(__file__).parent
    return f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>预测研究 · 整体回测</title>
    <meta name="viewport" content="width=device-width,initial-scale=1"><style>{(source/'report.css').read_text(encoding='utf-8')}</style></head>
    <body class="report-page"><h1>预测研究</h1>
    <section id="filters">
      <label>阶段<select id="stage"></select></label><label>目标<select id="metric"></select></label>
      <label>时点<select id="point"></select></label><label>方法<select id="method"></select></label>
      <label>车型或活动<select id="model"></select></label><label id="segmentFilter" hidden>发布场景<select id="segment"></select></label><div id="case-filters" hidden><label>偏差方向<select id="direction"><option value="">全部</option><option>高估</option><option>低估</option><option>准确</option><option value="正常">正常（±10% 内）</option><option>未出数</option><option>待结算</option></select></label>
      <label>绝对偏差下限（台）<input type="number" id="minimum" min="0" placeholder="不限"></label>
      <label>对照基准<select id="relative"><option value="">全部</option><option value="-1">误差更小</option><option value="0">相同</option><option value="1">误差更大</option></select></label>
      <label>记录来源<select id="source"><option value="">全部来源</option><option>当日留档</option><option>现有汇总回算</option></select></label></div>
    </section>
    <nav><button data-panel="methods">方法对比</button><button data-panel="timing">分时与收盘结果</button><button data-panel="cases">逐活动明细</button><button data-panel="tuning">参数优化</button><p class="report-meta">{meta}</p></nav>
    <main id="results"></main><dialog id="detail"></dialog>
    {appendix}
    {DATA_TAG}{payload}</script>
    <script>{(source/'report.js').read_text(encoding='utf-8')}</script></body></html>"""


def refresh_view():
    """Rebuild the private index only. Its batch links and model outputs stay frozen."""
    if REPORT.resolve(strict=True) != REPORT:
        raise ValueError('回测报告路径重定向，已停止刷新')
    original = REPORT.read_bytes().decode('utf-8')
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
            or not all(isinstance(data.get(k), list) for k in ('archived', 'rows', 'steadyPairs', 'summary'))
            or not all(isinstance(data.get(k), dict) for k in ('stages', 'metrics', 'timing'))
            or not all(isinstance(data['timing'].get(k), list)
                       for k in ('rules', 'points', 'comparisons', 'decisions', 'cases'))):
        raise ValueError('回测数据结构不兼容，未覆盖原报告')
    del data, rest
    html = render_view(meta[1], appendix, payload)
    stamp = re.search(r'<!--forecast-run [^ ]+ -->', header)
    if stamp:
        html = html.replace('<head>', '<head>' + stamp[0], 1)
    with tempfile.NamedTemporaryFile(dir=REPORT.parent, delete=False) as handle:
        temporary = Path(handle.name)
    try:
        temporary.write_bytes(html.encode('utf-8'))
        if REPORT.read_bytes().decode('utf-8') != original:
            raise ValueError('报告已由其他任务更新，请重试')
        temporary.replace(REPORT)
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
