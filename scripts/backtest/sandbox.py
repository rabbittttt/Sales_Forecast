"""Read-only dynamic sandbox. Only the selected point crosses the response boundary."""
from __future__ import annotations

import base64
import gzip
import hashlib
import json
import re
import threading
from pathlib import Path

import study
from run import (Edition, cache_directory, cache_path, expected, forecast_database_path,
                 forecast_summary_path, open_workbook, score)
from replay import as_date, checkpoints, quantity, steady_periods
from selection import BASELINE, RULE, enrich

HERE = Path(__file__).resolve().parent
STAGES = ('small', 'launch', 'steady')
TARGETS = {'small': ['small_orders'], 'launch': ['gross','small_to_big','direct'], 'steady': ['W1','W2','W3','W4','4W']}


def pack(value):
    return base64.b64encode(gzip.compress(study.json_text(value).encode(), compresslevel=1, mtime=0)).decode()


def point_key(case):
    return hashlib.sha256(study.json_text([case[k] for k in ('activity','cutoff','label')]).encode()).hexdigest()[:24]


def catalog(edition):
    return {point_key(c):c for c in checkpoints(edition, None, STAGES, None, include_open=True) if not c.get('skip')}


def trial(edition, case, metric, primary, second, history):
    stage = case['stage']
    start, end = '', ''
    if stage == 'steady':
        start, end = (x.isoformat() for x in steady_periods(as_date(case['asOf']))[metric])
    values = {BASELINE[stage]:primary}
    if stage == 'launch':
        values['参数法'] = second
    # Never call the current activity's terminal accessor to create a prediction.
    truth = {(method,metric):(None,start,end) for method in values}
    estimates = [dict(method=method,metric=metric,prediction=amount,periodStart=start,periodEnd=end)
                 for method,amount in values.items()]
    history=list(history)
    candidates = enrich(edition, list(score(case,truth,estimates)), history)
    rule = next(r for r in candidates if r['method']==RULE)
    results = [{k:r.get(k) for k in ('method','prediction','ratio','ratioN','rate','periodStart','periodEnd')}
               for r in candidates if r['method']!=RULE]
    return dict(rows=results, observed=rule.get('observed'), selected=rule['selected'], baseline=rule['baseline'],
                support=rule['support'], decision=rule['decision'] if history else '本批次无更早的同截点已结算回放')


def frame(page, data, case):
    """Run the existing dashboard just as workspace.cjs does, without any browser drafts."""
    model,stage = case['model'],case['stage']
    targets = data.get('targets', [])
    if stage=='steady':
        targets = data.get('steady_targets', []) + targets
    target = next((t for t in targets if t['name']==model), None)
    if target is None:
        return b'<!doctype html><body data-empty></body>'
    owner = dict(id='replay',type='generation',name=target.get('primary_generation') or model,modules=['sales_forecast'])
    hour=case.get('hourEnd')
    stamp=case['asOf'] + ('T00:00:00' if hour is None else f'T{hour:02}:59:59')
    main = dict(app_mode='forecast',subjects=[owner],raw_files=[],chart_assets={},meta={'generated_at': stamp},
                config=dict(forecast_as_of_date=case['asOf'],module_order=['sales_forecast'],
                            module_labels={'sales_forecast':'销量预测'},grain_labels={'week':'周'}))
    # Keep the target's own visible prefix for its curve. No in-progress peers.
    data=dict(data,target={})
    data['small_order_history']=[r for r in data.get('small_order_history',[]) if
        model in (r.get('generation'),r.get('model')) or ((r.get('small_end_date') or '9999') < case['asOf'] and r.get('total_complete'))]
    workspace=dict(kind='forecast_workspace',title='销量预测',data=data)
    view=dict(periods=['预测'],default_period='预测',pages={'预测':dict(layout='workspace',workspace=workspace)})
    blocks={'replay|sales_forecast':pack({'views':{'week':view}})}
    page = re.sub(r'window.DASHBOARD_DATA_B64="[^"]*";', 'window.DASHBOARD_DATA_B64="'+pack(main)+'";',page,count=1)
    page = re.sub(r'window.DASHBOARD_BLOCKS_B64=.*?;</script>',
                  'window.DASHBOARD_BLOCKS_B64='+study.json_text(blocks)+';</script>',page,count=1,flags=re.S)
    if pack(main) not in page or blocks['replay|sales_forecast'] not in page:
        raise ValueError('未知工作区版本')
    return isolated(page)


def isolated(page):
    # Browser calculations have no access to saved formal weights/imports or other attempts.
    prelude = """<script>
    for(const key of ['localStorage','sessionStorage']){
      const memory=new Map();
      Object.defineProperty(window,key,{value:{getItem:k=>memory.get(k)??(k.startsWith('forecast-sandbox-weights:')?window.frameElement?.dataset.weights:null)??null,setItem:(k,v)=>memory.set(k,String(v)),
        removeItem:k=>memory.delete(k),clear:()=>memory.clear()}});
    }
    </script>"""
    return page.replace('<head>', '<head>'+prelude,1).encode()


def archive_path(folder, case):
    if not folder or case.get('hourEnd') is not None:
        return None
    path=folder/(case['cutoff']+'.html')
    if path.is_file() and not path.is_symlink():
        return path
    return None


def reveal(edition, case, metric, amount):
    if not quantity(amount) or int(amount)!=amount:
        raise ValueError('未锁定有效报数')
    if case['stage']=='steady':
        a,b=steady_periods(as_date(case['asOf']))[metric]
        actual=edition.steady_actual(case['model'],a,b)
        end=b
    else:
        end=as_date(case['end'])
        actual=edition.terminal(case['model'],metric)
    if end>=edition.as_of or actual is None:
        return dict(reason='周期未结束' if end>=edition.as_of else '实绩不完整')
    return dict(actual=actual,error=amount-actual,absolute=abs(amount-actual))


def breakdown(edition, signature, case, metric):
    """Read only this point's cached inputs after revealing a completed launch."""
    from attribution import annotate
    if case['stage'] != 'launch' or not study.training_dir(signature, study.version()).is_dir():
        return []
    try:
        path = cache_path(cache_directory(forecast_summary_path(), signature), case)
        if not path.is_file() or path.is_symlink():
            return []
        predictions = json.loads(path.read_text(encoding='utf-8'))
        rows = list(score(case, expected(case, edition), predictions))
    except (OSError, ValueError, KeyError, TypeError):
        # An unavailable replay must not suppress the settled total.
        return []
    return [{k: r[k] for k in ('method', 'prediction', 'steps', 'unexplained')}
            for r in annotate(rows) if r['metric'] == metric and r.get('error') is not None]


class Research:
    def __init__(self, monitor):
        self.monitor=monitor
        self.lock=threading.Lock()
        self.key=None

    def load(self):
        summary,db=forecast_summary_path(),forecast_database_path()
        key=tuple((p.stat().st_size,p.stat().st_mtime_ns) for p in (summary,db))
        if self.key != key:
            with open_workbook(db,source_path=summary) as book:
                edition=Edition(book)
                self.signature=book.signature
            self.edition=edition
            self.cases=catalog(edition)
            self.key=key

    def __call__(self, query, api):
        if not api:
            shell=(HERE/'sandbox.html').read_text(encoding='utf-8')
            return shell.replace('__STYLE__',(HERE/'report.css').read_text(encoding='utf-8')).replace(
                '__APP__',(HERE/'sandbox.js').read_text(encoding='utf-8')).encode(), 'text/html'
        with self.lock:
            self.load()
            response=self.read(query)
            if isinstance(response,bytes):
                return response,'text/html'
            return study.json_text(response).encode(),'application/json'

    def read(self, query):
        action=query.get('action')
        edition=self.edition
        if action=='catalog':
            options=[]
            for key,c in self.cases.items():
                primary=edition.masters.get(c['model'],{}).get('primary_generation') or c['model']
                periods={k:[a.isoformat(),b.isoformat()] for k,(a,b) in steady_periods(as_date(c['asOf'])).items()} if c['stage']=='steady' else None
                options.append(dict(hasArchive=bool(archive_path(self.monitor.slices_dir,c)),key=key,primary=primary,periods=periods,**{k:c.get(k) for k in
                    ('model','stage','day','activity','label','cutoff','hourEnd','start')}))
            return dict(cases=options,edition=self.signature,targets=TARGETS,source=self.monitor.slices_dir.parent.name if self.monitor.slices_dir else 'local')
        if query.get('edition')!=self.signature:
            raise ValueError('汇总批次已变化')
        case=self.cases[query['key']]
        stage=case['stage']
        metric=query['metric']
        if metric not in TARGETS[stage]:
            raise ValueError('预测目标无效')
        if action=='frame':
            data=edition.payload(forecast_summary_path(),as_date(case['cutoff']),case.get('hourEnd'))
            page,_=self.monitor.page()
            if not page:
                raise RuntimeError('当前页面未发布')
            return frame(page.decode('utf-8'),data or {},case)
        if action=='trial':
            def value(key):
                n=float(query[key]) if query.get(key) else None
                return n if quantity(n) else None
            import tuning
            version=study.version()
            history=list(study.previous(self.signature,version,stage,case['cutoff'],case['label']))
            result=trial(edition,case,metric,value('primary'),value('second'),history)
            result['testBatch']=study.test_batch(self.signature)
            for entry in result['rows']:
                if entry['method'] not in tuning.ORIGINAL[stage]:
                    continue
                point=dict(case,method=entry['method'],metric=metric,
                           periodStart=entry['periodStart'] or '',periodEnd=entry['periodEnd'] or '')
                current=study.parameter_point(self.signature,version,point)
                entry['tuning']=tuning.advice(history,current,entry['prediction'])
            return result
        if action in ('reveal','archive'):
            answer=reveal(edition,case,metric,float(query['locked']))
            archived=archive_path(self.monitor.slices_dir,case)
            if action=='archive':
                if not archived or 'actual' not in answer:
                    raise ValueError('无可核验的当日留档')
                raw=archived.read_text(encoding='utf-8')
                # The archived page is replayed in memory only after the reveal.
                # It may have been published before the day's close.
                meta='<meta name="forecast-slice-date" content="'+case['cutoff']+'">'
                return isolated(raw.replace('</head>',meta+'</head>',1))
            if 'actual' in answer and query.get('breakdown') == '1':
                answer['breakdown'] = breakdown(edition, self.signature, case, metric)
            return dict(answer,hasArchive=bool(archived))
        raise ValueError('unknown action')
