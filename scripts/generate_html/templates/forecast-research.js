  // A live draft and its sandbox have separate storage. Historical replay
  // shares one form for trial and blind mode, regardless of the parent draft.
  const localReport = location.protocol === 'file:' && /\/output_file\/static\/[^/]+$/i.test(location.pathname);
  const baseWorkspace = sandboxMode ? 'weights' : 'forecast';
  const workspaceLabels = {forecast:'销量预测',backtest:'历史预测回测',sandbox:'测试沙盒'};
  let researchNav, researchPanel, sandboxLink, researchView = baseWorkspace;

  function researchTarget(view) {
    if (view === 'backtest') {
      return new URL(localReport ? '../../analysis_outputs/预测回测/回测报告.html' : 'backtest/', location.href);
    }
    const url = new URL(location.href);
    const current = document.querySelector('.forecast-workspace')?._forecastComparison?.name;
    const params = url.searchParams;
    for (const key of ['workspace','slice','replay']) params.delete(key);
    params.set('sandbox','1');
    params.set('study',view === 'blind' ? 'blind' : 'trial');
    params.set('model',current || state.forecastCampaign || subject()?.name || '');
    params.set('stage',state.forecastStage || 'launch');
    params.set('owner',sandboxWeightKey());
    if (sandboxSlice) params.set('day',sandboxSlice);
    return url;
  }

  function markWorkspace(view) {
    const active = view === 'forecast' || view === 'backtest' ? view : 'sandbox';
    for (const item of researchNav.querySelectorAll('[data-workspace-view]')) {
      if (item.dataset.workspaceView === active) item.setAttribute('aria-current','page');
      else item.removeAttribute('aria-current');
    }
    const modes = researchNav.querySelector('.forecast-sandbox-modes');
    modes.hidden = localReport || active !== 'sandbox';
    for (const item of modes.children) {
      item.setAttribute('aria-pressed',String(item.dataset.sandboxMode === (view === 'weights' ? 'weights' : 'trial')));
    }
  }

  function syncResearchView(requestedView) {
    if (!researchNav) return false;
    const key = requestedView || (!localReport && new URLSearchParams(location.search).get('workspace'));
    const view = ['backtest','trial','blind'].includes(key) ? key : baseWorkspace;
    if (view === researchView) return view !== baseWorkspace;
    researchView = view;
    markWorkspace(view);
    const embedded = view !== baseWorkspace;
    document.body.classList.toggle('forecast-study-open',embedded);
    researchPanel.replaceChildren();
    researchPanel.hidden = !embedded;
    if (!embedded) {
      researchNav.querySelector('[aria-current]').focus({preventScroll:true});
      window.dispatchEvent(new Event('resize'));
      return true;
    }
    const frame = document.createElement('iframe');
    frame.id = 'forecastStudyFrame';
    frame.title = view === 'backtest' ? workspaceLabels.backtest : '测试沙盒 · 历史试算';
    const loading = document.createElement('div');
    loading.setAttribute('role','status');
    loading.textContent = '正在加载' + frame.title + '…';
    frame.onload = () => {
      const doc = frame.contentDocument;
      if (doc?.title === 'Error response') {
        loading.textContent = '当前服务尚未加载' + frame.title + '，请重启销量预测服务。';
        frame.remove();
        return;
      }
      loading.remove();
      if (doc) {
        const theme=getComputedStyle(document.documentElement);
        for (const key of ['ui-font','page','card','line','ink','ink-2','muted','primary','primary-strong',
                           'primary-soft','positive','negative','control-line','control-line-hover','control-radius',
                           'type-body','type-note']) {
          const value=theme.getPropertyValue('--'+key);
          if (value) doc.documentElement.style.setProperty('--'+key,value);
        }
      }
      if (view === 'backtest') {
        const stage = doc?.getElementById('stage');
        if (stage && stage.value !== state.forecastStage &&
            Array.from(stage.options).some(o => o.value === state.forecastStage)) {
          stage.value = state.forecastStage;
          stage.dispatchEvent(new Event('change'));
        }
        const back = doc?.querySelector('a[href="../"]');
        if (back) back.onclick = event => { event.preventDefault(); navigateResearch(baseWorkspace); };
      } else {
        // Keep old ?workspace=blind links usable without mounting a second calculator.
        doc?.getElementById('studySwitch')?.addEventListener('change', event => {
          if (!frame.isConnected) return;
          researchView = event.target.checked ? 'blind' : 'trial';
          const url = new URL(location.href);
          url.searchParams.set('workspace',researchView);
          history.replaceState(history.state,'',url);
        });
      }
    };
    frame.src = researchTarget(view).href;
    researchPanel.append(loading,frame);
    return true;
  }

  function navigateResearch(view) {
    if (view === researchView || (view === 'trial' && researchView === 'blind')) return;
    if (view === 'sandbox') {
      if (researchView === 'weights' || researchView === 'trial' || researchView === 'blind') return;
      view = localReport || sandboxMode ? 'weights' : 'trial';
    }
    if (view !== baseWorkspace && (view === 'weights' || view === 'forecast')) {
      sandboxLink.click();
      return;
    }
    if (localReport) return syncResearchView(view);
    const url = new URL(location.href);
    if (view === baseWorkspace) {
      if (history.state?.fromForecast) return history.back();
      url.searchParams.delete('workspace');
    } else {
      url.searchParams.set('workspace',view);
    }
    if (researchView === baseWorkspace) history.pushState({...history.state,fromForecast:true},'',url);
    else history.replaceState(history.state,'',url);
    syncResearchView();
  }

  function mountResearchNav(link) {
    sandboxLink = link;
    if (researchNav) return true;
    if (!localReport && !document.querySelector('meta[name="forecast-slices"]')) return false;
    researchNav = document.createElement('nav');
    researchNav.className = 'forecast-main-nav';
    researchNav.setAttribute('aria-label','销量预测工作区');
    const icons = {
      backtest:'M3 10a9 9 0 1 1 2 8M3 4v6h6M12 7v5l3 2',
      sandbox:'M5 3h14v18H5zM8 7h8M9 12h.3m5.4 0h.3M9 16h.3m5.4 0h.3'
    };
    for (const [view,label] of Object.entries(workspaceLabels)) {
      const item = document.createElement('button');
      item.type = 'button';
      item.dataset.workspaceView = view;
      if (icons[view]) {
        item.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + icons[view] + '"/></svg>';
      } else {
        item.append(document.querySelector('.brand-mark').cloneNode(true));
      }
      item.append(label);
      item.onclick = () => navigateResearch(view);
      researchNav.append(item);
    }
    const modes = document.createElement('div');
    modes.className = 'forecast-sandbox-modes';
    modes.setAttribute('role','group');
    modes.setAttribute('aria-label','沙盒数据与参数');
    for (const [mode,label] of [['trial','历史试算'],['weights','参数调试']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.dataset.sandboxMode = mode;
      button.onclick = () => navigateResearch(mode);
      modes.append(button);
    }
    researchNav.append(modes);
    markWorkspace(baseWorkspace);
    researchPanel = document.createElement('section');
    researchPanel.className = 'forecast-study-panel';
    researchPanel.hidden = true;
    document.querySelector('.topbar').before(researchNav,researchPanel);
    if (!localReport && sandboxQuery.has('workspace')) requestAnimationFrame(() => syncResearchView());
    return true;
  }
