  // The report is a separate, immutable publication. The sandbox has its own
  // storage and cut-off. Mount only the selected page, keeping the draft in place.
  const researchViews = {
    forecast: [sandboxMode ? '测试沙盒' : '销量预测', ''],
    backtest: ['历史预测回测', 'M3 10a9 9 0 1 1 2 8M3 4v6h6M12 7v5l3 2'],
    trial: ['方法试算', 'M5 3h14v18H5zM8 7h8M9 12h.3m5.4 0h.3M9 16h.3m5.4 0h.3'],
    blind: ['历史盲测', 'M3 3l18 18M9 5.5A10 10 0 0 1 12 5q6 0 10 7l-2 3M6 6q-2 2-4 6 4 7 10 7 3 0 5-1.5M9 9a4 4 0 0 0 6 6']
  };
  const localReport = location.protocol === 'file:' && /\/output_file\/static\/[^/]+$/i.test(location.pathname);
  let researchNav, researchPanel, researchView = 'forecast';

  function researchTarget(view) {
    if (view === 'backtest') {
      return new URL(localReport ? '../../analysis_outputs/预测回测/回测报告.html' : 'backtest/', location.href);
    }
    const url = new URL(location.href);
    const current = document.querySelector('.forecast-workspace')?._forecastComparison?.name;
    const params = url.searchParams;
    for (const key of ['workspace', 'slice', 'replay']) params.delete(key);
    params.set('sandbox', '1');
    params.set('study', view);
    params.set('model', current || state.forecastCampaign || subject()?.name || '');
    params.set('stage', state.forecastStage || 'launch');
    params.set('owner', sandboxWeightKey());
    if (sandboxSlice) params.set('day', sandboxSlice);
    // Switching between trial and blind should follow the selected checkpoint.
    const other = researchPanel.querySelector('iframe')?.contentDocument?.getElementById('studySwitch');
    if (other?.href) {
      const previous = new URL(other.href);
      for (const key of ['model','stage','day','checkpoint','metric']) {
        if (previous.searchParams.has(key)) params.set(key, previous.searchParams.get(key));
      }
    }
    return url;
  }

  function syncResearchView(requestedView) {
    if (!researchNav) return false;
    const key = requestedView || new URLSearchParams(location.search).get('workspace');
    const view = Object.hasOwn(researchViews, key) ? key : 'forecast';
    if (view === researchView || (localReport && view !== 'backtest' && view !== 'forecast')) return view !== 'forecast';
    const target = view === 'forecast' ? null : researchTarget(view);
    researchView = view;
    const selected = researchNav.querySelector('[data-workspace-view="' + view + '"]');
    researchNav.querySelector('[aria-current]')?.removeAttribute('aria-current');
    selected.setAttribute('aria-current', 'page');
    document.body.classList.toggle('forecast-study-open', !!target);
    researchPanel.replaceChildren();
    researchPanel.hidden = !target;
    if (!target) {
      selected.focus({preventScroll:true});
      window.dispatchEvent(new Event('resize'));
      return true;
    }
    const frame = document.createElement('iframe');
    frame.id = 'forecastStudyFrame';
    frame.title = researchViews[view][0];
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
      if (view === 'backtest') {
        const stage = doc?.getElementById('stage');
        if (stage && stage.value !== state.forecastStage &&
            Array.from(stage.options).some(o => o.value === state.forecastStage)) {
          stage.value = state.forecastStage;
          stage.dispatchEvent(new Event('change'));
        }
        const back = doc?.querySelector('a[href="../"]');
        if (back) back.onclick = event => { event.preventDefault(); navigateResearch('forecast'); };
      }
    };
    frame.src = target.href;
    researchPanel.append(loading, frame);
    return true;
  }

  function navigateResearch(view) {
    if (view === researchView) return;
    if (localReport) return syncResearchView(view);
    const url = new URL(location.href);
    if (view === 'forecast') {
      if (history.state?.fromForecast) return history.back();
      url.searchParams.delete('workspace');
    } else {
      url.searchParams.set('workspace', view);
    }
    if (researchView === 'forecast') {
      history.pushState({...history.state, fromForecast:true}, '', url);
    } else {
      history.replaceState(history.state, '', url);
    }
    syncResearchView();
  }

  function mountResearchNav() {
    if (researchNav || !(localReport || document.querySelector('meta[name="forecast-slices"]'))) return;
    researchNav = document.createElement('nav');
    researchNav.className = 'forecast-main-nav';
    researchNav.setAttribute('aria-label','销量预测工作区');
    for (const [view,[label,icon]] of Object.entries(researchViews)) {
      if (localReport && !['forecast','backtest'].includes(view)) continue;
      const item = document.createElement('button');
      item.type = 'button';
      item.dataset.workspaceView = view;
      if (icon) {
        item.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + icon + '"/></svg>';
      } else {
        item.append(document.querySelector('.brand-mark').cloneNode(true));
        item.setAttribute('aria-current','page');
      }
      item.append(label);
      item.onclick = () => navigateResearch(view);
      researchNav.append(item);
    }
    researchPanel = document.createElement('section');
    researchPanel.className = 'forecast-study-panel';
    researchPanel.hidden = true;
    document.querySelector('.topbar').before(researchNav, researchPanel);
    if (!localReport && sandboxQuery.has('workspace')) requestAnimationFrame(() => syncResearchView());
  }
