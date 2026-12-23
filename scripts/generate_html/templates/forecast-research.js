  // Keep the formal forecast mounted while the report is open.
  const localReport = location.protocol === 'file:' && /\/output_file\/static\/[^/]+$/i.test(location.pathname);
  const baseWorkspace = sandboxMode ? 'weights' : 'forecast';
  const researchLabels = {single:'单车方案对比',overview:'整体回测',ledger:'逐活动明细',weights:'权重试算'};
  const reportViews = new Set(['single','overview','ledger']);
  const reportFilters = new Map();
  let researchNav, researchPanel, sandboxLink, researchView = baseWorkspace;

  function researchTarget(view) {
    const current = document.querySelector('.forecast-workspace')?._forecastComparison?.name;
    const original = current || state.forecastCampaign || subject()?.name || '';
    const overview = reportFilters.get('overview');
    const tuning = view==='weights' && overview;
    const model = overview?.model || original;
    const stage = tuning?.stage || overview?.stage || state.forecastStage || 'launch';
    if (reportViews.has(view)) {
      const url = new URL(localReport ? '../../analysis_outputs/预测回测/回测报告.html' : 'backtest/',location.href);
      const defaults = {stage,metric:overview?.metric||'',
        point:overview?.point||'',method:overview?.method||'',focusModel:original};
      const saved = reportFilters.get('overview') || reportFilters.get(view);
      url.search = new URLSearchParams({...defaults,...saved,section:view});
      if (saved) delete saved.entry;
      return url;
    }
    const url = new URL(location.href);
    const params = url.searchParams;
    for (const key of ['workspace','slice','replay','study','editor']) params.delete(key);
    params.set('sandbox','1');
    const owner = DATA.subjects.find(item=>item.name===model)?.id;
    params.set('editor','1');
    params.set('subject',owner || state.subject);
    params.set('forecastStage',stage);
    params.set('forecastCampaign',model);
    return url;
  }

  function markWorkspace(view) {
    const active = view === 'forecast' ? 'forecast' : 'research';
    if (document.documentElement.classList.contains('planhub-embedded')) {
      if (active === 'forecast') document.querySelector('.module-bar').append(researchNav);
      else if (researchNav.parentElement !== document.body) researchPanel.before(researchNav);
    }
    for (const item of researchNav.querySelectorAll('[data-workspace-view]')) {
      if (item.dataset.workspaceView === active) item.setAttribute('aria-current','page');
      else item.removeAttribute('aria-current');
    }
    const tabs = researchNav.querySelector('.forecast-research-tabs');
    tabs.hidden = active !== 'research';
    for (const item of tabs.querySelectorAll('[data-research-view]')) {
      item.setAttribute('aria-pressed',String(item.dataset.researchView === (view === 'weights' ? 'overview' : view)));
    }
    const editor = tabs.querySelector('[data-weight-editor]');
    editor.hidden = view!=='weights';
    editor.textContent = view === 'weights' ? '方案对比' : '权重试算';
  }

  function researchMessage(event) {
    const frame = researchPanel.querySelector('iframe');
    if (!frame || event.source !== frame.contentWindow || (location.protocol !== 'file:' && event.origin !== location.origin)) return;
    const {type,values} = event.data || {};
    if (!values || typeof values!=='object') return;
    if (type === 'forecast:open-section' && reportViews.has(values.section)) {
      navigateResearch(values.section);
      return;
    }
    if (type === 'forecast:ledger-count' && typeof values.count === 'string') {
      const tab = researchNav.querySelector('[data-research-view="ledger"]');
      if (tab) {
        let badge = tab.querySelector('.research-tab-badge');
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'research-tab-badge';
          tab.append(badge);
        }
        badge.textContent = values.count;
      }
      return;
    }
    // Only filter identifiers travel between views, never outcomes or drafts.
    const pick = keys => Object.fromEntries(keys.filter(k=>typeof values[k]==='string').map(k=>[k,values[k]]));
    if (type === 'forecast:filters') {
      reportFilters.set(reportViews.has(researchView)?'overview':researchView,pick(['panel','stage','metric','point','method','model','segment',
        'direction','minimum','measure','timeline','windowStart','source','page','scroll']));
    }
  }

  // Keep update controls outside the report, including for older reports.
  let removeReportTools;
  function mountReportTools(frame, view) {
    const doc = frame.contentDocument;
    if (localReport || !reportViews.has(view) || !doc?.querySelector('.report-page')) return;
    const tools = document.createElement('div');
    tools.className = 'forecast-report-tools';
    tools.innerHTML = '<div><span data-report-generated></span><span data-report-cutoff></span></div>' +
      '<span role="status"></span><button type="button">更新报告</button>';
    const button = tools.querySelector('button');
    const message = tools.querySelector('[role=status]');
    const embedded = document.documentElement.classList.contains('planhub-embedded');
    const wide = matchMedia(embedded ? '(min-width: 960px)' : '(min-width: 1300px)');
    const place = () => {
      if (wide.matches) researchNav.append(tools);
      else researchPanel.prepend(tools);
    };
    place();
    wide.addEventListener('change',place);
    const api = new URL('api/backtest', location.href);
    const link = doc.querySelector('a[href^="批次/"]');
    let revision = link?.getAttribute('href').split('/')[1];
    let timer, checking = false, building = false, closed = false, requested = false;
    const visible = () => !document.hidden && frame.getClientRects().length &&
      (!window.frameElement || window.frameElement.checkVisibility?.({visibilityProperty:true}) !== false);
    async function poll(manual = false) {
      if (closed || (!manual && !visible())) return;
      if (checking) {
        if (manual) requested = true;
        return;
      }
      checking = true;
      clearTimeout(timer);
      if (manual) button.disabled = true;
      try {
        const options = manual ? {method:'POST', headers:{'X-Forecast-Report':'refresh'}} : {};
        const response = await fetch(api,{...options,cache:'no-store'});
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (closed) return;
        if (revision && result.revision && revision !== result.revision) {
          removeReportTools();
          // Refresh the current history entry, so Back still returns to the forecast.
          frame.contentWindow.location.replace(researchTarget(view).href);
          return;
        }
        revision = result.revision || revision;
        tools.querySelector('[data-report-generated]').textContent = result.generated_at
          ? '生成 ' + result.generated_at.replace('T',' ') : '';
        tools.querySelector('[data-report-cutoff]').textContent = result.cutoff ? '数据截止 ' + result.cutoff : '';
        building = result.state === 'building';
        message.textContent = result.state === 'error' ? result.message :
          building ? ('更新中 ' + (result.progress || '')).trim() : '';
        button.textContent = result.state === 'error' ? '重试' : '更新报告';
      } catch {
        message.textContent = '回测服务连接失败';
      } finally {
        checking = false;
        button.disabled = building;
        if (!closed && requested && !building) {
          requested = false;
          poll(true);
        } else if (!closed) {
          requested = false;
          timer = setTimeout(tick, building ? 5000 : 15000);
        }
      }
    }
    function tick() {
      if (closed) return;
      if (visible()) poll();
      else timer = setTimeout(tick, 15000);
    }
    button.onclick = () => poll(true);
    const resume = () => { if (visible()) poll(); };
    document.addEventListener('visibilitychange',resume);
    removeReportTools = () => {
      closed = true;
      clearTimeout(timer);
      wide.removeEventListener('change',place);
      document.removeEventListener('visibilitychange',resume);
      tools.remove();
      removeReportTools = null;
    };
    tick();
  }

  function syncResearchView(requestedView) {
    if (!researchNav) return false;
    const key = requestedView || new URLSearchParams(location.search).get('workspace');
    const aliases = {tuning:'overview',backtest:'overview',research:'single',trial:'overview',blind:'overview',review:'overview',sandbox:'overview'};
    const view = Object.hasOwn(aliases,key) ? aliases[key] : Object.hasOwn(researchLabels,key) ? key : baseWorkspace;
    if (view === researchView) return view !== baseWorkspace;
    const previousView = researchView;
    researchView = view;
    markWorkspace(view);
    const embedded = view !== baseWorkspace;
    document.body.classList.toggle('forecast-study-open',embedded);
    const existingFrame = researchPanel.querySelector('#forecastStudyFrame');
    if (reportViews.has(previousView) && reportViews.has(view) && existingFrame) {
      existingFrame.title = '预测研究 · ' + researchLabels[view];
      existingFrame.contentWindow?.postMessage({type:'forecast:section',section:view},localReport?'*':location.origin);
      return true;
    }
    removeReportTools?.();
    researchPanel.replaceChildren();
    researchPanel.hidden = !embedded;
    if (!embedded) {
      researchNav.querySelector(researchNav.closest('.module-bar') ? '[data-workspace-view="research"]' : '[aria-current]').focus({preventScroll:true});
      window.dispatchEvent(new Event('resize'));
      return true;
    }
    const frame = document.createElement('iframe');
    frame.id = 'forecastStudyFrame';
    frame.title = '预测研究 · '+researchLabels[view];
    const loading = document.createElement('div');
    loading.setAttribute('role','status');
    loading.textContent = '正在加载' + researchLabels[view] + '…';
    frame.onload = () => {
      if (!frame.isConnected) return;
      const doc = frame.contentDocument;
      if (doc?.title === 'Error response') {
        loading.textContent = '当前服务尚未加载' + researchLabels[view] + '，请重启销量预测服务。';
        frame.remove();
        return;
      }
      loading.remove();
      if (!doc) return;
      const theme=getComputedStyle(document.documentElement);
      for (const name of ['ui-font','page','card','line','ink','ink-2','muted','primary','primary-strong',
                         'primary-soft','positive','negative','control-line','control-line-hover','control-radius',
                         'type-body','type-note']) {
        const value=theme.getPropertyValue('--'+name);
        if (value) doc.documentElement.style.setProperty('--'+name,value);
      }
      frame.contentWindow?.postMessage({type:'forecast:section',section:reportViews.has(researchView)?researchView:'single'},localReport?'*':location.origin);
      removeReportTools?.();
      mountReportTools(frame,view);
      const back = doc.querySelector('a[href="../"]');
      if (back) back.onclick = event => {event.preventDefault();navigateResearch('forecast')};
    };
    frame.src = researchTarget(view).href;
    researchPanel.append(loading,frame);
    return true;
  }

  function navigateResearch(view) {
    if (view === 'research') {
      if (researchView !== 'forecast') return;
      view = 'single';
      reportFilters.clear();
    }
    if (view === researchView) return;
    if (view === 'forecast' && sandboxMode) return sandboxLink.click();
    if (localReport) return syncResearchView(view);
    const url = new URL(location.href);
    if (view === baseWorkspace) url.searchParams.delete('workspace');
    else url.searchParams.set('workspace',view);
    // The browser's previous entry may belong to the portal or a sibling iframe.
    // Reserve one entry for Back, then reuse it for explicit workspace switches.
    if (researchView === baseWorkspace && !history.state?.fromForecast) {
      history.pushState({...history.state,fromForecast:true},'',url);
    } else {
      history.replaceState(history.state,'',url);
    }
    syncResearchView(view);
  }

  function mountResearchNav(link) {
    sandboxLink = link;
    if (sandboxMode && sandboxQuery.get('editor')==='1' && window.parent!==window) {
      document.body.classList.add('forecast-weight-editor');
      return true;
    }
    if (researchNav) return true;
    if (!localReport && !document.querySelector('meta[name="forecast-slices"]')) return false;
    researchNav = document.createElement('nav');
    researchNav.className = 'forecast-main-nav';
    researchNav.setAttribute('aria-label','销量预测工作区');
    for (const [view,label] of [['forecast','销量预测'],['research','预测研究']]) {
      const item = document.createElement('button');
      item.type = 'button';
      item.dataset.workspaceView = view;
      if (view === 'research') {
        item.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6M7 12V9m3 3V6m3 6v-2"/></svg>';
      } else if (!document.documentElement.classList.contains('planhub-embedded')) {
        item.append(document.querySelector('.brand-mark').cloneNode(true));
      }
      item.append(label);
      item.onclick = () => navigateResearch(view);
      researchNav.append(item);
    }
    const tabs = document.createElement('div');
    tabs.className = 'forecast-research-tabs';
    tabs.setAttribute('role','group');
    tabs.setAttribute('aria-label','预测研究');
    for (const [view,label] of Object.entries(researchLabels)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      if (view === 'weights') button.dataset.weightEditor = '';
      else button.dataset.researchView = view;
      button.onclick = () => navigateResearch(view==='weights' ? 'overview' : view);
      tabs.append(button);
    }
    researchNav.append(tabs);
    researchPanel = document.createElement('section');
    researchPanel.className = 'forecast-study-panel';
    researchPanel.hidden = true;
    document.querySelector('.topbar').before(researchNav,researchPanel);
    markWorkspace(baseWorkspace);
    window.addEventListener('message',researchMessage);
    if (!localReport && sandboxQuery.has('workspace')) requestAnimationFrame(() => syncResearchView());
    return true;
  }
