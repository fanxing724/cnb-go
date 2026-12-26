(() => {
  'use strict';

  const CONV_KEY = 'cnb-go-webui:conversations:v1';
  const SETTINGS_KEY = 'cnb-go-webui:settings:v1';
  const ACCESS_KEY_STORE = 'cnb-go-webui:access-key';
  const STATS_KEY = 'cnb-go-webui:model-stats:v1';

  const FALLBACK_CONFIG = {
    app: 'cnb-go',
    title: 'cnb-go 内网模型工作台',
    models: [],
    defaultModel: 'hy4.1-flash',
    defaults: { maxTokens: 4096, temperature: 0.7 },
    authRequired: false,
    upstream: { host: 'api.cnb.cool', network: 'CNB 内网' },
  };

  const $ = (sel) => document.querySelector(sel);

  const el = {
    sidebar: $('#sidebar'),
    backdrop: $('#backdrop'),
    menuBtn: $('#menuBtn'),
    sidebarClose: $('#sidebarClose'),
    navChat: $('#navChat'),
    navModels: $('#navModels'),
    navChatCount: $('#navChatCount'),
    navModelCount: $('#navModelCount'),
    newChat: $('#newChat'),
    convSearch: $('#convSearch'),
    convSearchClear: $('#convSearchClear'),
    convList: $('#convList'),
    statusDot: $('#statusDot'),
    statusText: $('#statusText'),
    viewTitle: $('#viewTitle'),
    viewSubtitle: $('#viewSubtitle'),
    statusPill: $('#statusPill'),
    statusPillDot: $('#statusPillDot'),
    statusPillText: $('#statusPillText'),
    modelChip: $('#modelChip'),
    modelChipIcon: $('#modelChipIcon'),
    modelChipName: $('#modelChipName'),
    modelSwitcher: $('#modelSwitcher'),
    switcherClose: $('#switcherClose'),
    switcherSearch: $('#switcherSearch'),
    switcherList: $('#switcherList'),
    switcherAll: $('#switcherAll'),
    clearBtn: $('#clearBtn'),
    settingsBtn: $('#settingsBtn'),
    offlineBanner: $('#offlineBanner'),
    retryHealth: $('#retryHealth'),
    chatView: $('#chatView'),
    chatScroll: $('#chatScroll'),
    welcome: $('#welcome'),
    welcomeCurrentModel: $('#welcomeCurrentModel'),
    welcomeModelCount: $('#welcomeModelCount'),
    welcomeStatus: $('#welcomeStatus'),
    welcomeModelLink: $('#welcomeModelLink'),
    messages: $('#messages'),
    input: $('#input'),
    sendBtn: $('#sendBtn'),
    stopBtn: $('#stopBtn'),
    composerModelHint: $('#composerModelHint'),
    modelsView: $('#modelsView'),
    refreshModels: $('#refreshModels'),
    statAvailable: $('#statAvailable'),
    statAvailableSub: $('#statAvailableSub'),
    statProbe: $('#statProbe'),
    statProbeSub: $('#statProbeSub'),
    statCurrent: $('#statCurrent'),
    statCurrentSub: $('#statCurrentSub'),
    statHealth: $('#statHealth'),
    statHealthSub: $('#statHealthSub'),
    probeStatusText: $('#probeStatusText'),
    probeProgressBar: $('#probeProgressBar'),
    probeMeta: $('#probeMeta'),
    probeAll: $('#probeAll'),
    probeStop: $('#probeStop'),
    statusFilter: $('#statusFilter'),
    modelSearch: $('#modelSearch'),
    modelSearchClear: $('#modelSearchClear'),
    filterChips: $('#filterChips'),
    modelsGrid: $('#modelsGrid'),
    modelsError: $('#modelsError'),
    modelsErrorText: $('#modelsErrorText'),
    modelsRetry: $('#modelsRetry'),
    modelsEmpty: $('#modelsEmpty'),
    modelsClearFilters: $('#modelsClearFilters'),
    drawerBackdrop: $('#drawerBackdrop'),
    configDrawer: $('#configDrawer'),
    drawerClose: $('#drawerClose'),
    drawerModelCard: $('#drawerModelCard'),
    systemPrompt: $('#systemPrompt'),
    maxTokens: $('#maxTokens'),
    temperature: $('#temperature'),
    tempValue: $('#tempValue'),
    accessKey: $('#accessKey'),
    keyField: $('#keyField'),
    drawerHealth: $('#drawerHealth'),
    drawerChecked: $('#drawerChecked'),
    drawerModelCount: $('#drawerModelCount'),
    drawerRequests: $('#drawerRequests'),
    settingsReset: $('#settingsReset'),
    settingsSave: $('#settingsSave'),
    toast: $('#toast'),
  };

  const state = {
    config: FALLBACK_CONFIG,
    models: [],
    modelsLoading: true,
    modelsError: '',
    catalogMeta: null,
    currentView: 'chat',
    conversations: [],
    currentId: null,
    convQuery: '',
    modelQuery: '',
    modelFilter: 'all',
    switcherOpen: false,
    switcherQuery: '',
    streaming: false,
    abort: null,
    accessKey: sessionStorage.getItem(ACCESS_KEY_STORE) || '',
    settings: loadSettings(),
    health: { status: 'checking', checkedAt: null },
    modelRuntime: {},
    probes: {},
    probe: { running: false, total: 0, done: 0, current: null, abort: null },
    statusFilter: 'all',
    modelStats: loadModelStats(),
    stickToBottom: true,
    activeEl: null,
    toastTimer: null,
  };

  /* ================= Storage helpers ================= */
  function loadSettings() {
    const defaults = { systemPrompt: '', maxTokens: 4096, temperature: 0.7 };
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      return {
        systemPrompt: typeof parsed.systemPrompt === 'string' ? parsed.systemPrompt : '',
        maxTokens: Number(parsed.maxTokens) > 0 ? Number(parsed.maxTokens) : defaults.maxTokens,
        temperature: Number.isFinite(Number(parsed.temperature)) ? Number(parsed.temperature) : defaults.temperature,
      };
    } catch {
      return defaults;
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
    } catch {
      /* ignore storage errors */
    }
  }

  function loadModelStats() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STATS_KEY) || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out = {};
      for (const [id, s] of Object.entries(parsed)) {
        if (s && typeof s === 'object') {
          out[id] = {
            requests: Number(s.requests) || 0,
            lastLatencyMs: Number(s.lastLatencyMs) || 0,
            lastUsedAt: Number(s.lastUsedAt) || 0,
          };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  function saveModelStats() {
    try {
      localStorage.setItem(STATS_KEY, JSON.stringify(state.modelStats));
    } catch {
      /* ignore */
    }
  }

  function recordModelSuccess(id, latencyMs) {
    const prev = state.modelStats[id] || { requests: 0, lastLatencyMs: 0, lastUsedAt: 0 };
    state.modelStats[id] = {
      requests: prev.requests + 1,
      lastLatencyMs: Math.max(0, Math.round(latencyMs)),
      lastUsedAt: Date.now(),
    };
    saveModelStats();
  }

  function recordModelFailure(id, message) {
    state.modelRuntime[id] = { status: 'error', message: String(message || '请求失败').slice(0, 160), at: Date.now() };
  }

  function clearModelFailure(id) {
    delete state.modelRuntime[id];
  }

  function totalRequests() {
    return Object.values(state.modelStats).reduce((sum, s) => sum + (s.requests || 0), 0);
  }

  function uid() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  }

  function loadConversations() {
    try {
      const raw = localStorage.getItem(CONV_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        state.conversations = parsed
          .filter((c) => c && typeof c === 'object' && Array.isArray(c.messages))
          .map((c) => ({
            id: typeof c.id === 'string' ? c.id : uid(),
            title: typeof c.title === 'string' && c.title ? c.title : '新对话',
            model: typeof c.model === 'string' ? c.model : state.config.defaultModel,
            messages: c.messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant')),
            updatedAt: Number(c.updatedAt) || Date.now(),
          }));
      }
    } catch {
      state.conversations = [];
    }
    if (!state.conversations.length) {
      const conv = blankConversation();
      state.conversations.push(conv);
      state.currentId = conv.id;
    } else {
      state.currentId = state.conversations[0].id;
    }
  }

  function saveConversations() {
    try {
      const slim = state.conversations.map((c) => ({
        id: c.id,
        title: c.title,
        model: c.model,
        updatedAt: c.updatedAt,
        messages: c.messages.map((m) => ({
          role: m.role,
          content: m.content || '',
          ...(m.reasoning ? { reasoning: m.reasoning } : {}),
          ...(m.model ? { model: m.model } : {}),
          ...(m.usage ? { usage: m.usage } : {}),
          ...(m.finish_reason ? { finish_reason: m.finish_reason } : {}),
          ...(m.stopped ? { stopped: true } : {}),
          ...(m.error ? { error: m.error } : {}),
          ...(m.ts ? { ts: m.ts } : {}),
        })),
      }));
      localStorage.setItem(CONV_KEY, JSON.stringify(slim));
    } catch {
      /* ignore quota errors */
    }
  }

  function blankConversation(modelId) {
    const ids = state.models.map((m) => m.id);
    let model = modelId || state.config.defaultModel;
    if (ids.length && !ids.includes(model)) model = ids[0];
    return {
      id: uid(),
      title: '新对话',
      model,
      messages: [],
      updatedAt: Date.now(),
    };
  }

  function currentConv() {
    let conv = state.conversations.find((c) => c.id === state.currentId);
    if (!conv) {
      conv = state.conversations[0];
      if (!conv) {
        conv = blankConversation();
        state.conversations.push(conv);
      }
      state.currentId = conv.id;
    }
    return conv;
  }

  function ensureSelectionValid() {
    if (!state.models.length) return;
    const conv = currentConv();
    if (!state.models.some((m) => m.id === conv.model)) {
      const def = state.models.find((m) => m.id === state.config.defaultModel);
      conv.model = def ? def.id : state.models[0].id;
      saveConversations();
    }
  }

  /* ================= Model helpers ================= */
  function normalizeModel(raw) {
    const id = String(raw?.id || '').trim();
    const caps = Array.isArray(raw?.capabilities)
      ? raw.capabilities.map((c) => String(c).trim()).filter(Boolean).slice(0, 8)
      : ['对话', '流式'];
    const aliases = Array.isArray(raw?.aliases)
      ? raw.aliases.map((c) => String(c).trim()).filter(Boolean).slice(0, 8)
      : [];
    const reasoningEfforts = Array.isArray(raw?.reasoningEfforts)
      ? raw.reasoningEfforts.map((c) => String(c).trim()).filter(Boolean).slice(0, 8)
      : [];
    const positiveNumber = (value) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    };
    return {
      id,
      name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : id,
      provider: typeof raw?.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : 'CNB 内网',
      description: typeof raw?.description === 'string' ? raw.description : '',
      capabilities: caps,
      recommended: Boolean(raw?.recommended),
      badge: typeof raw?.badge === 'string' ? raw.badge : '',
      protocol: typeof raw?.protocol === 'string' ? raw.protocol : 'OpenAI 兼容',
      stream: raw?.stream !== false,
      status: raw?.status || 'available',
      aliases,
      isDefault: Boolean(raw?.isDefault),
      credits: typeof raw?.credits === 'string' ? raw.credits : '',
      maxInputTokens: positiveNumber(raw?.maxInputTokens),
      maxOutputTokens: positiveNumber(raw?.maxOutputTokens),
      reasoningEfforts,
      defaultEffort: typeof raw?.defaultEffort === 'string' ? raw.defaultEffort : '',
      canDisableThinking: typeof raw?.canDisableThinking === 'boolean' ? raw.canDisableThinking : null,
      promoText: typeof raw?.promoText === 'string' ? raw.promoText : '',
      source: typeof raw?.source === 'string' ? raw.source : '',
    };
  }

  function getModelInfo(id) {
    return (
      state.models.find((m) => m.id === id) || {
        id,
        name: id,
        provider: 'CNB 内网',
        description: '',
        capabilities: [],
        recommended: false,
        badge: '',
        protocol: 'OpenAI 兼容',
        stream: true,
        status: 'available',
      }
    );
  }

  function modelInitial(id) {
    const info = getModelInfo(id);
    const name = (info.name || id || 'M').trim();
    return name.charAt(0).toUpperCase() || 'M';
  }

  function probeCounts() {
    let ok = 0;
    let bad = 0;
    let unprobed = 0;
    for (const m of state.models) {
      const probe = state.probes[m.id];
      if (!probe) unprobed += 1;
      else if (probe.ok) ok += 1;
      else bad += 1;
    }
    return { ok, bad, unprobed, total: state.models.length, probed: ok + bad };
  }

  function lastProbeTime() {
    let latest = 0;
    for (const probe of Object.values(state.probes)) {
      const ts = probe?.checked_at ? Date.parse(probe.checked_at) : 0;
      if (Number.isFinite(ts) && ts > latest) latest = ts;
    }
    return latest || 0;
  }

  function modelStatus(id) {
    if (state.health.status === 'offline') {
      return { key: 'offline', label: '服务离线', cls: 'bad' };
    }
    const probe = state.probes[id];
    if (probe && probe.ok === false) {
      return { key: 'unavailable', label: '不可用', cls: 'bad' };
    }
    if (!probe) {
      return { key: 'unprobed', label: '未探测', cls: 'muted' };
    }
    if (state.modelRuntime[id]?.status === 'error') {
      return { key: 'error', label: '对话异常', cls: 'warn' };
    }
    return { key: 'available', label: '可用', cls: 'ok' };
  }

  function applyChatProbe(id, actualModel, latencyMs) {
    const prev = state.probes[id];
    if (!prev || prev.ok === false || (actualModel && prev.actual_model !== actualModel)) {
      state.probes[id] = {
        id,
        ok: true,
        status: 200,
        latency_ms: Math.round(latencyMs),
        actual_model: actualModel || prev?.actual_model || null,
        error: null,
        checked_at: new Date().toISOString(),
        source: 'chat',
      };
    }
  }

  function matchesModelQuery(model, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    const haystack = [
      model.id,
      model.name,
      model.provider,
      model.description,
      model.badge,
      model.credits,
      ...(model.aliases || []),
      ...(model.capabilities || []),
    ]
      .join(' ')
      .toLowerCase();
    return q.split(/\s+/).every((token) => haystack.includes(token));
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '-';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(1)} s`;
  }

  function formatTokens(n) {
    const num = Number(n);
    if (!Number.isFinite(num) || num <= 0) return '';
    if (num >= 1000000) {
      const m = num / 1000000;
      return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
    }
    if (num >= 1000) return `${Math.round(num / 1000)}K`;
    return String(Math.round(num));
  }

  function formatTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function formatClock(ts) {
    if (!ts) return '-';
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[c]);
  }

  /* ================= Markdown ================= */
  function renderInline(raw) {
    let s = escapeHtml(raw);
    s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    return s;
  }

  function renderTextBlock(text) {
    const lines = String(text).replace(/\r\n/g, '\n').split('\n');
    let html = '';
    let listType = null;
    let para = [];
    const closeList = () => {
      if (listType) {
        html += `</${listType}>`;
        listType = null;
      }
    };
    const flushPara = () => {
      if (para.length) {
        html += `<p>${para.map(renderInline).join('<br>')}</p>`;
        para = [];
      }
    };
    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (!line.trim()) {
        closeList();
        flushPara();
        continue;
      }
      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        closeList();
        flushPara();
        const level = Math.min(4, heading[1].length + 1);
        html += `<h${level}>${renderInline(heading[2])}</h${level}>`;
        continue;
      }
      const quote = line.match(/^>\s?(.*)$/);
      if (quote) {
        closeList();
        flushPara();
        html += `<blockquote>${renderInline(quote[1])}</blockquote>`;
        continue;
      }
      const ul = line.match(/^\s*[-*+]\s+(.*)$/);
      if (ul) {
        flushPara();
        if (listType !== 'ul') {
          closeList();
          html += '<ul>';
          listType = 'ul';
        }
        html += `<li>${renderInline(ul[1])}</li>`;
        continue;
      }
      const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (ol) {
        flushPara();
        if (listType !== 'ol') {
          closeList();
          html += '<ol>';
          listType = 'ol';
        }
        html += `<li>${renderInline(ol[1])}</li>`;
        continue;
      }
      closeList();
      para.push(line);
    }
    closeList();
    flushPara();
    return html;
  }

  function renderMarkdown(src) {
    if (!src) return '';
    const parts = String(src).split('```');
    let html = '';
    for (let i = 0; i < parts.length; i += 1) {
      if (i % 2 === 0) {
        html += renderTextBlock(parts[i]);
      } else {
        const raw = parts[i];
        const nl = raw.indexOf('\n');
        let lang = '';
        let code = raw;
        if (nl >= 0) {
          lang = raw.slice(0, nl).trim().slice(0, 24);
          code = raw.slice(nl + 1);
        }
        const cleanCode = code.replace(/\n$/, '');
        html += `<div class="code-block"><div class="code-head"><span>${escapeHtml(lang || 'code')}</span><button class="code-copy" type="button">复制</button></div><pre><code>${escapeHtml(cleanCode)}</code></pre></div>`;
      }
    }
    return html;
  }

  /* ================= Navigation & view rendering ================= */
  function renderNav() {
    const isChat = state.currentView === 'chat';
    el.navChat.classList.toggle('active', isChat);
    el.navModels.classList.toggle('active', !isChat);
    el.chatView.hidden = !isChat;
    el.modelsView.hidden = isChat;
    el.clearBtn.hidden = !isChat;
    el.navChatCount.textContent = String(state.conversations.length);
    el.navModelCount.textContent = state.modelsLoading ? '…' : state.modelsError && !state.models.length ? '!' : String(state.models.length);
    renderTopbarTitle();
  }

  function catalogSourceLabel() {
    const meta = state.catalogMeta;
    if (!meta) return '';
    if (meta.mode === 'static') return '静态目录';
    if (meta.active === 'config') return '实时目录';
    if (meta.active === 'static') return meta.error ? '回退静态目录' : '静态目录';
    if (meta.active === 'unavailable') return '目录不可用';
    return '';
  }

  function renderTopbarTitle() {
    if (state.currentView === 'models') {
      el.viewTitle.textContent = '模型列表';
      const sourceLabel = catalogSourceLabel();
      const count = state.modelsLoading
        ? '正在加载模型列表…'
        : state.modelsError && !state.models.length
          ? '模型列表加载失败'
          : `${state.models.length} 个可用模型 · CNB 内网${sourceLabel ? ` · ${sourceLabel}` : ''}`;
      el.viewSubtitle.textContent = count;
      return;
    }
    const conv = currentConv();
    const info = getModelInfo(conv.model);
    el.viewTitle.textContent = conv.title || '新对话';
    el.viewSubtitle.textContent = state.streaming
      ? `${info.name} · 正在生成…`
      : `${info.name} · CNB 内网直连`;
  }

  function renderModelChip() {
    const conv = currentConv();
    el.modelChipIcon.textContent = modelInitial(conv.model);
    el.modelChipName.textContent = getModelInfo(conv.model).name;
    el.modelChip.disabled = state.streaming;
    el.modelChip.title = state.streaming ? '生成中无法切换模型' : `${getModelInfo(conv.model).name}（${conv.model}）`;
  }

  function renderComposerMeta() {
    const conv = currentConv();
    const info = getModelInfo(conv.model);
    el.composerModelHint.textContent = `流式输出 · ${info.name} · 思考过程可见`;
    el.input.placeholder = `向 ${info.name} 发消息…（Enter 发送，Shift+Enter 换行）`;
  }

  function renderWelcome() {
    const conv = currentConv();
    el.welcome.hidden = conv.messages.length > 0;
    const info = getModelInfo(conv.model);
    el.welcomeCurrentModel.textContent = info.name;
    const counts = probeCounts();
    el.welcomeModelCount.textContent = state.modelsLoading
      ? '加载中…'
      : state.modelsError && !state.models.length
        ? '—'
        : counts.probed
          ? `${counts.ok}/${counts.total} 可用`
          : `${counts.total} 个`;
    el.welcomeStatus.textContent =
      state.health.status === 'online' ? '在线' : state.health.status === 'offline' ? '离线' : '检测中';
  }

  /* ================= Sidebar conversations ================= */
  function getFilteredConversations() {
    const q = state.convQuery.trim().toLowerCase();
    const sorted = [...state.conversations].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (!q) return sorted;
    return sorted.filter((c) => {
      if ((c.title || '').toLowerCase().includes(q)) return true;
      return c.messages.some((m) => (m.content || '').toLowerCase().includes(q) || (m.reasoning || '').toLowerCase().includes(q));
    });
  }

  function renderSidebarList() {
    el.convSearchClear.hidden = !state.convQuery;
    el.convList.innerHTML = '';
    const list = getFilteredConversations();
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'conv-empty';
      empty.innerHTML = state.convQuery
        ? '没有找到匹配的对话<br>尝试更换关键词'
        : '暂无历史对话<br>点击上方“新建对话”开始';
      el.convList.appendChild(empty);
      return;
    }
    for (const conv of list) {
      const item = document.createElement('div');
      item.className = `conv-item${conv.id === state.currentId ? ' active' : ''}`;
      item.setAttribute('role', 'button');
      item.setAttribute('tabindex', '0');
      item.dataset.id = conv.id;

      const main = document.createElement('div');
      main.className = 'conv-main';
      const title = document.createElement('span');
      title.className = 'conv-title';
      title.textContent = conv.title || '新对话';
      const sub = document.createElement('span');
      sub.className = 'conv-sub';
      const askCount = conv.messages.filter((m) => m.role === 'user').length;
      sub.textContent = `${askCount} 条提问 · ${getModelInfo(conv.model).name}`;
      main.append(title, sub);

      const del = document.createElement('button');
      del.className = 'conv-del';
      del.type = 'button';
      del.title = '删除对话';
      del.setAttribute('aria-label', '删除对话');
      del.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      del.addEventListener('click', (ev) => {
        ev.stopPropagation();
        deleteConversation(conv.id);
      });
      item.append(main, del);

      const switchTo = () => {
        if (conv.id === state.currentId) {
          closeSidebar();
          return;
        }
        stopGeneration();
        state.currentId = conv.id;
        state.currentView = 'chat';
        renderAll();
        closeSidebar();
      };
      item.addEventListener('click', switchTo);
      item.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          switchTo();
        }
      });
      el.convList.appendChild(item);
    }
  }

  function deleteConversation(id) {
    const exists = state.conversations.some((c) => c.id === id);
    if (!exists) return;
    if (id === state.currentId) stopGeneration();
    state.conversations = state.conversations.filter((c) => c.id !== id);
    if (!state.conversations.length) {
      const fresh = blankConversation();
      state.conversations.push(fresh);
      state.currentId = fresh.id;
    } else if (id === state.currentId) {
      state.currentId = state.conversations[0].id;
    }
    saveConversations();
    renderAll();
    showToast('对话已删除', 'success');
  }

  /* ================= Model switcher (topbar) ================= */
  function openSwitcher() {
    if (state.streaming) {
      showToast('正在生成回复，请先停止或等待完成', 'error');
      return;
    }
    state.switcherOpen = true;
    state.switcherQuery = '';
    el.switcherSearch.value = '';
    renderModelSwitcher();
    el.modelChip.setAttribute('aria-expanded', 'true');
    setTimeout(() => el.switcherSearch.focus(), 0);
  }

  function closeSwitcher() {
    if (!state.switcherOpen) return;
    state.switcherOpen = false;
    renderModelSwitcher();
    el.modelChip.setAttribute('aria-expanded', 'false');
  }

  function renderModelSwitcher() {
    el.modelSwitcher.hidden = !state.switcherOpen;
    el.modelChip.setAttribute('aria-expanded', String(state.switcherOpen));
    if (!state.switcherOpen) return;
    if (state.modelsLoading) {
      el.switcherList.innerHTML = '<div class="switcher-skeleton"></div><div class="switcher-skeleton"></div><div class="switcher-skeleton"></div>';
      return;
    }
    if (state.modelsError && !state.models.length) {
      el.switcherList.innerHTML = '<div class="switcher-empty">模型列表加载失败，请查看模型列表页重试</div>';
      return;
    }
    const list = state.models.filter((m) => matchesModelQuery(m, state.switcherQuery));
    if (!list.length) {
      el.switcherList.innerHTML = '<div class="switcher-empty">未找到匹配的模型</div>';
      return;
    }
    const conv = currentConv();
    el.switcherList.innerHTML = list
      .map((m) => {
        const active = conv.model === m.id;
        const probe = state.probes[m.id];
        const status = modelStatus(m.id);
        const tags = (m.capabilities || []).slice(0, 2).join(' · ');
        const route = probe?.actual_model && probe.actual_model !== m.id ? ` · 实际 ${probe.actual_model}` : '';
        const dotCls = status.cls === 'ok' ? 'ok' : status.cls === 'bad' ? 'bad' : status.cls === 'warn' ? 'warn' : '';
        return `<button class="switcher-item${active ? ' active' : ''}${status.key === 'unavailable' ? ' unavailable' : ''}" type="button" role="option" aria-selected="${active}" data-id="${escapeHtml(m.id)}">
          <span class="m-icon">${escapeHtml(modelInitial(m.id))}</span>
          <span class="switcher-item-main">
            <span class="switcher-item-name"><span class="dot ${dotCls}"></span>${escapeHtml(m.name)}</span>
            <span class="switcher-item-id">${escapeHtml(m.id)}${escapeHtml(route)}${tags ? ` · ${escapeHtml(tags)}` : ''}</span>
          </span>
          ${active ? '<svg class="check" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"/></svg>' : ''}
        </button>`;
      })
      .join('');
  }

  /* ================= Model management / Models view ================= */
  function renderModelStatsCards() {
    const counts = probeCounts();
    el.statAvailable.textContent = state.modelsLoading ? '…' : state.modelsError && !state.models.length ? '—' : String(counts.total);
    el.statAvailableSub.textContent = '来自 CNB 内网';
    el.statProbe.textContent = state.modelsLoading ? '…' : counts.probed ? `${counts.ok}/${counts.total}` : '未探测';
    el.statProbeSub.textContent = counts.probed
      ? `可用 ${counts.ok} · 不可用 ${counts.bad} · 未探测 ${counts.unprobed}`
      : '点击“探测全部模型”验证';
    const conv = currentConv();
    const info = getModelInfo(conv.model);
    el.statCurrent.textContent = info.name;
    el.statCurrentSub.textContent = info.id;
  }

  function passCapability(model) {
    if (state.modelFilter === 'all') return true;
    if (state.modelFilter === 'recommended') return Boolean(model.recommended);
    return (model.capabilities || []).includes(state.modelFilter);
  }

  function passStatus(model) {
    if (state.statusFilter === 'all') return true;
    const probe = state.probes[model.id];
    if (state.statusFilter === 'available') return Boolean(probe?.ok);
    if (state.statusFilter === 'unavailable') return Boolean(probe && probe.ok === false);
    if (state.statusFilter === 'unprobed') return !probe;
    return true;
  }

  function renderFilterChips() {
    const searched = state.models.filter((m) => matchesModelQuery(m, state.modelQuery));

    const allCaps = [];
    for (const m of state.models) {
      for (const c of m.capabilities || []) {
        if (!allCaps.includes(c)) allCaps.push(c);
      }
    }
    const validFilters = ['all', 'recommended', ...allCaps];
    if (!validFilters.includes(state.modelFilter)) state.modelFilter = 'all';

    const forStatus = searched.filter(passCapability);
    const statusOptions = [
      { key: 'all', label: '全部', count: forStatus.length },
      { key: 'available', label: '可用', count: forStatus.filter((m) => state.probes[m.id]?.ok).length },
      { key: 'unavailable', label: '不可用', count: forStatus.filter((m) => state.probes[m.id] && state.probes[m.id].ok === false).length },
      { key: 'unprobed', label: '未探测', count: forStatus.filter((m) => !state.probes[m.id]).length },
    ];
    if (!statusOptions.some((o) => o.key === state.statusFilter)) state.statusFilter = 'all';
    el.statusFilter.innerHTML = statusOptions
      .map((opt) => {
        const active = state.statusFilter === opt.key;
        return `<button class="seg-btn${active ? ' active' : ''}" type="button" data-status="${escapeHtml(opt.key)}" aria-pressed="${active}">${escapeHtml(opt.label)}<span class="seg-count">${opt.count}</span></button>`;
      })
      .join('');

    const forChips = searched.filter(passStatus);
    const chips = [
      { key: 'all', label: '全部', count: forChips.length },
      { key: 'recommended', label: '推荐', count: forChips.filter((m) => m.recommended).length },
      ...allCaps.map((c) => ({
        key: c,
        label: c,
        count: forChips.filter((m) => (m.capabilities || []).includes(c)).length,
      })),
    ];
    el.filterChips.innerHTML = chips
      .map((chip) => {
        const active = state.modelFilter === chip.key;
        return `<button class="filter-chip${active ? ' active' : ''}" type="button" data-filter="${escapeHtml(chip.key)}" aria-pressed="${active}">${escapeHtml(chip.label)}<span class="chip-count">${chip.count}</span></button>`;
      })
      .join('');
  }

  function buildModelCard(model) {
    const conv = currentConv();
    const isActive = conv.model === model.id;
    const status = modelStatus(model.id);
    const probe = state.probes[model.id];
    const stats = state.modelStats[model.id];
    const runtime = state.modelRuntime[model.id];
    const probing = state.probe.running && state.probe.current === model.id;
    const badgeText = model.badge || (model.recommended ? '推荐' : '');
    const capsHtml = (model.capabilities || [])
      .map((c) => `<span class="cap-tag">${escapeHtml(c)}</span>`)
      .join('');

    const actual = probe?.actual_model || null;
    const routed = Boolean(actual && actual !== model.id);
    const probeTime = probe?.checked_at ? Date.parse(probe.checked_at) : 0;
    const probeLine = probe
      ? `最近探测 ${formatClock(probeTime)}${probe.ok ? ` · HTTP ${probe.status || 200} · ${formatDuration(probe.latency_ms)}` : ' · 失败'}${probe.source === 'chat' ? ' · 来自对话验证' : ''}`
      : '尚未探测';
    const alertMsg = probe && probe.ok === false
      ? `探测失败：${probe.error || '未知错误'}`
      : runtime
        ? `上次对话失败：${runtime.message || '未知错误'}`
        : '';
    const metaItems = [
      ['提供方', model.provider],
      ['调用协议', model.protocol],
      model.maxInputTokens ? ['上下文', formatTokens(model.maxInputTokens)] : null,
      model.maxOutputTokens ? ['最大输出', formatTokens(model.maxOutputTokens)] : null,
      model.credits ? ['计费', model.credits] : null,
      model.aliases?.length ? ['别名', model.aliases.join(', ')] : null,
      ['上游实际', actual || '未探测'],
      ['探测耗时', probe && probe.ok ? formatDuration(probe.latency_ms) : '-'],
    ];
    const metaHtml = metaItems
      .filter(Boolean)
      .map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`)
      .join('');

    const card = document.createElement('article');
    card.className = `model-card${isActive ? ' active' : ''}${state.health.status === 'offline' ? ' offline' : ''}${probing ? ' probing' : ''}`;
    card.dataset.id = model.id;
    card.innerHTML = `
      <div class="model-card-head">
        <div class="m-icon">${escapeHtml(modelInitial(model.id))}</div>
        <div class="model-card-title">
          <div class="model-card-name">
            <span>${escapeHtml(model.name)}</span>
            ${badgeText ? `<span class="model-reco">${escapeHtml(badgeText)}</span>` : ''}
            ${isActive ? '<span class="current-chip">当前使用</span>' : ''}
          </div>
          <div class="model-id">${escapeHtml(model.id)}</div>
        </div>
        <span class="model-badge ${status.cls}">${escapeHtml(status.label)}</span>
      </div>
      <p class="model-desc">${escapeHtml(model.description || 'CNB 内网可用模型。')}</p>
      <div class="model-tags">${capsHtml || '<span class="cap-tag">对话</span>'}</div>
      <dl class="model-meta">${metaHtml}</dl>
      ${routed ? `<div class="model-route-note">该模型 ID 由上游路由为 <strong>${escapeHtml(actual)}</strong></div>` : ''}
      ${model.promoText ? `<div class="model-route-note">${escapeHtml(model.promoText)}</div>` : ''}
      <div class="model-probe-line">${escapeHtml(probeLine)}${stats ? ` · 对话 ${stats.requests} 次` : ''}</div>
      ${alertMsg ? `<div class="model-alert">${escapeHtml(alertMsg)}</div>` : ''}
      <div class="model-card-foot">
        <button class="ghost-btn small probe-model-btn" type="button"${state.probe.running ? ' disabled' : ''}>${probing ? '<span class="spinner"></span>探测中…' : '探测'}</button>
        <button class="primary-btn small use-model-btn${isActive ? ' used' : ''}" type="button">${isActive ? '当前使用' : '使用该模型'}</button>
        <button class="ghost-btn small new-with-model-btn" type="button">新对话</button>
      </div>`;
    return card;
  }

  function skeletonCard() {
    const div = document.createElement('div');
    div.className = 'model-skeleton';
    div.innerHTML = `
      <div class="sk-row"><div class="sk-avatar"></div><div style="flex:1;display:flex;flex-direction:column;gap:7px"><div class="sk-line w40"></div><div class="sk-line w55"></div></div></div>
      <div class="sk-line w70"></div>
      <div class="sk-line w55"></div>
      <div class="sk-row"><div class="sk-line w40"></div><div class="sk-line w40"></div></div>`;
    return div;
  }

  function renderModelsView() {
    renderModelStatsCards();
    renderProbeUi();
    el.modelSearchClear.hidden = !state.modelQuery;

    if (state.modelsLoading) {
      el.modelsError.hidden = true;
      el.modelsEmpty.hidden = true;
      el.filterChips.innerHTML = '';
      el.statusFilter.innerHTML = '';
      el.modelsGrid.innerHTML = '';
      for (let i = 0; i < 4; i += 1) el.modelsGrid.appendChild(skeletonCard());
      return;
    }

    if (state.modelsError && !state.models.length) {
      el.modelsGrid.innerHTML = '';
      el.filterChips.innerHTML = '';
      el.statusFilter.innerHTML = '';
      el.modelsEmpty.hidden = true;
      el.modelsError.hidden = false;
      el.modelsErrorText.textContent = state.modelsError;
      return;
    }

    el.modelsError.hidden = true;
    renderFilterChips();

    const list = state.models
      .filter((m) => matchesModelQuery(m, state.modelQuery))
      .filter(passCapability)
      .filter(passStatus);

    if (!list.length) {
      el.modelsGrid.innerHTML = '';
      el.modelsEmpty.hidden = false;
      return;
    }
    el.modelsEmpty.hidden = true;
    el.modelsGrid.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const model of list) frag.appendChild(buildModelCard(model));
    el.modelsGrid.appendChild(frag);
  }

  /* ================= Health & status ================= */
  function healthMeta() {
    if (state.health.status === 'online') {
      return { text: '在线 · 内网连接正常', short: '在线', dot: 'ok', cls: 'ok' };
    }
    if (state.health.status === 'offline') {
      return { text: '离线 · 无法连接服务', short: '离线', dot: 'bad', cls: 'bad' };
    }
    return { text: '正在检测服务…', short: '检测中', dot: 'warn', cls: '' };
  }

  function renderStatusIndicators() {
    const hm = healthMeta();
    el.statusDot.className = `dot ${hm.dot}`;
    el.statusText.textContent = hm.text;

    el.statusPill.classList.remove('online', 'offline');
    if (state.health.status === 'online') el.statusPill.classList.add('online');
    if (state.health.status === 'offline') el.statusPill.classList.add('offline');
    el.statusPillDot.className = `dot ${hm.dot}`;
    el.statusPillText.textContent = hm.short;

    el.offlineBanner.hidden = state.health.status !== 'offline';
    el.welcomeStatus.textContent = hm.short;
    el.statHealth.textContent = hm.short;
    el.statHealth.className = hm.cls;
    el.statHealthSub.textContent = state.health.checkedAt ? `最近检测 ${formatClock(state.health.checkedAt)}` : '正在检查连接';
    el.drawerHealth.textContent = hm.short;
    el.drawerHealth.className = hm.cls;
    el.drawerChecked.textContent = state.health.checkedAt ? formatClock(state.health.checkedAt) : '-';
    el.drawerModelCount.textContent = state.modelsLoading ? '加载中…' : `${state.models.length} 个`;
    el.drawerRequests.textContent = `${totalRequests()} 次`;
  }

  async function checkHealth(silent = false) {
    const prevStatus = state.health.status;
    if (!silent) {
      el.retryHealth.disabled = true;
      el.retryHealth.textContent = '检测中…';
    }
    try {
      const res = await fetch('/health', { cache: 'no-store' });
      if (!res.ok) throw new Error('bad status');
      state.health = { status: 'online', checkedAt: Date.now() };
    } catch {
      state.health = { status: 'offline', checkedAt: Date.now() };
    } finally {
      if (!silent) {
        el.retryHealth.disabled = false;
        el.retryHealth.textContent = '重新检测';
      }
    }
    renderStatusIndicators();
    renderWelcome();
    renderDrawerContent();
    if (prevStatus !== state.health.status) {
      renderModelsView();
      renderModelSwitcher();
    }
  }

  /* ================= Config drawer ================= */
  function renderDrawerContent() {
    const conv = currentConv();
    const info = getModelInfo(conv.model);
    const status = modelStatus(conv.model);
    const probe = state.probes[conv.model];
    const capsHtml = (info.capabilities || []).map((c) => `<span class="cap-tag">${escapeHtml(c)}</span>`).join('');
    const probeLine = probe
      ? `最近探测 ${formatClock(probe.checked_at ? Date.parse(probe.checked_at) : 0)}${probe.ok ? ` · ${formatDuration(probe.latency_ms)}` : ' · 失败'}`
      : '尚未探测';
    el.drawerModelCard.innerHTML = `
      <div class="drawer-model-top">
        <div class="m-icon">${escapeHtml(modelInitial(conv.model))}</div>
        <div class="drawer-model-info">
          <div class="drawer-model-name">${escapeHtml(info.name)}</div>
          <div class="drawer-model-id">${escapeHtml(conv.model)}</div>
        </div>
        <span class="model-badge ${status.cls}">${escapeHtml(status.label)}</span>
      </div>
      <p class="drawer-model-desc">${escapeHtml(info.description || 'CNB 内网可用模型。')}</p>
      ${capsHtml ? `<div class="model-tags">${capsHtml}</div>` : ''}
      <div class="model-probe-line">${escapeHtml(probeLine)}${probe?.actual_model ? ` · 上游实际 ${escapeHtml(probe.actual_model)}` : ''}</div>
      <div class="drawer-model-actions">
        <button class="ghost-btn tiny" type="button" data-action="probe-model"${state.probe.running ? ' disabled' : ''}>探测此模型</button>
        <button class="ghost-btn tiny" type="button" data-action="new-chat">新建对话</button>
        <button class="ghost-btn tiny" type="button" data-action="switch-model">切换模型</button>
      </div>`;
  }

  function openDrawer() {
    state.drawerOpen = true;
    el.configDrawer.classList.add('open');
    el.configDrawer.setAttribute('aria-hidden', 'false');
    el.drawerBackdrop.classList.add('show');
    el.systemPrompt.value = state.settings.systemPrompt || '';
    el.maxTokens.value = String(state.settings.maxTokens || 4096);
    if (![...el.maxTokens.options].some((o) => o.value === el.maxTokens.value)) {
      const opt = document.createElement('option');
      opt.value = el.maxTokens.value;
      opt.textContent = el.maxTokens.value;
      el.maxTokens.appendChild(opt);
      el.maxTokens.value = opt.value;
    }
    el.temperature.value = String(state.settings.temperature ?? 0.7);
    el.tempValue.textContent = Number(el.temperature.value).toFixed(1);
    el.accessKey.value = state.accessKey;
    el.keyField.hidden = !state.config.authRequired && !state.accessKey;
    renderDrawerContent();
    renderStatusIndicators();
  }

  function closeDrawer() {
    if (!state.drawerOpen) return;
    state.drawerOpen = false;
    el.configDrawer.classList.remove('open');
    el.configDrawer.setAttribute('aria-hidden', 'true');
    el.drawerBackdrop.classList.remove('show');
  }

  function saveSettingsFromDrawer() {
    state.settings = {
      systemPrompt: el.systemPrompt.value,
      maxTokens: Number(el.maxTokens.value) || 4096,
      temperature: Number(el.temperature.value) || 0,
    };
    saveSettings();
    const key = el.accessKey.value.trim();
    state.accessKey = key;
    if (key) sessionStorage.setItem(ACCESS_KEY_STORE, key);
    else sessionStorage.removeItem(ACCESS_KEY_STORE);
    closeDrawer();
    showToast('设置已保存', 'success');
  }

  function resetSettingsForm() {
    el.systemPrompt.value = '';
    el.maxTokens.value = '4096';
    el.temperature.value = '0.7';
    el.tempValue.textContent = '0.7';
    showToast('已恢复默认值，点击“保存设置”生效');
  }

  /* ================= Chat messages ================= */
  function createAssistantElement(msg) {
    const root = document.createElement('div');
    root.className = 'msg assistant';
    root.innerHTML = `
      <div class="avatar" aria-hidden="true">cg</div>
      <div class="bubble-wrap">
        <div class="bubble">
          <details class="reasoning" hidden>
            <summary><span class="reasoning-label">思考过程</span></summary>
            <div class="reasoning-body"></div>
          </details>
          <div class="md"></div>
          <div class="stream-status" hidden><span class="typing"><i></i><i></i><i></i></span><span class="stream-label">正在连接模型…</span></div>
          <div class="err-note" hidden></div>
        </div>
        <div class="usage-line" hidden></div>
        <div class="msg-meta"></div>
      </div>`;
    root._parts = {
      bubble: root.querySelector('.bubble'),
      details: root.querySelector('.reasoning'),
      label: root.querySelector('.reasoning-label'),
      reasoningBody: root.querySelector('.reasoning-body'),
      md: root.querySelector('.md'),
      status: root.querySelector('.stream-status'),
      statusLabel: root.querySelector('.stream-label'),
      err: root.querySelector('.err-note'),
      usage: root.querySelector('.usage-line'),
      meta: root.querySelector('.msg-meta'),
    };
    return root;
  }

  function updateAssistantElement(root, msg, { streaming = false, isLast = false } = {}) {
    const p = root._parts;
    if (!p) return;
    const hasReasoning = Boolean(msg.reasoning);
    const hasContent = Boolean(msg.content);

    p.details.hidden = !hasReasoning;
    if (hasReasoning) {
      p.label.textContent = `思考过程 · ${msg.reasoning.length} 字`;
      p.reasoningBody.textContent = msg.reasoning;
      p.details.classList.toggle('thinking', streaming && !hasContent);
      if (streaming && hasContent && !msg._autoCollapsed) {
        msg._autoCollapsed = true;
        p.details.open = false;
      } else if (streaming && !hasContent) {
        p.details.open = true;
      }
    }

    let mdHtml = renderMarkdown(msg.content);
    if (streaming && hasContent) mdHtml += '<span class="cursor" aria-hidden="true"></span>';
    p.md.innerHTML = mdHtml;
    p.md.hidden = !hasContent;

    p.status.hidden = !streaming || hasContent;
    if (streaming && !hasContent) {
      const elapsed = msg._startedAt ? ` · ${((Date.now() - msg._startedAt) / 1000).toFixed(1)}s` : '';
      p.statusLabel.textContent = (hasReasoning ? '正在思考' : '正在连接模型') + elapsed;
    }

    const errText = msg.error || '';
    p.err.hidden = !errText;
    p.err.textContent = errText;
    p.bubble.classList.toggle('error', Boolean(errText) && !hasContent);

    const usage = msg.usage;
    if (usage && !streaming) {
      const bits = [];
      if (usage.prompt_tokens != null) bits.push(`输入 ${usage.prompt_tokens}`);
      if (usage.completion_tokens != null) bits.push(`输出 ${usage.completion_tokens}`);
      if (usage.total_tokens != null) bits.push(`共 ${usage.total_tokens} tokens`);
      if (msg.finish_reason === 'length') bits.push('达到最大输出限制，内容可能被截断');
      if (msg.stopped) bits.push('已停止生成');
      p.usage.hidden = !bits.length;
      p.usage.textContent = bits.join(' · ');
    } else if (msg.stopped && !streaming) {
      p.usage.hidden = false;
      p.usage.textContent = '已停止生成';
    } else {
      p.usage.hidden = true;
    }

    const modelName = msg.model || currentConv().model || state.config.defaultModel;
    const metaBits = [`<span class="tag">${escapeHtml(modelName)}</span>`];
    if (msg.ts) metaBits.push(`<span>${formatTime(msg.ts)}</span>`);
    if (!streaming) {
      const actions = [];
      if (hasContent) actions.push('<button class="mini-btn copy-msg" type="button">复制</button>');
      if (isLast) actions.push(`<button class="mini-btn regen-msg" type="button">${errText || !hasContent ? '重试' : '重新生成'}</button>`);
      if (actions.length) metaBits.push(`<span class="msg-actions">${actions.join('')}</span>`);
    }
    p.meta.innerHTML = metaBits.join('');
    root.dataset.role = 'assistant';
  }

  function createUserElement(msg) {
    const root = document.createElement('div');
    root.className = 'msg user';
    root.dataset.role = 'user';
    const wrap = document.createElement('div');
    wrap.className = 'bubble-wrap';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = msg.content;
    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    meta.innerHTML = `<span>你</span>${msg.ts ? `<span>${formatTime(msg.ts)}</span>` : ''}`;
    wrap.append(bubble, meta);
    root.append(wrap);
    return root;
  }

  function appendMessageElement(msg, index, opts = {}) {
    let node;
    if (msg.role === 'user') {
      node = createUserElement(msg);
    } else {
      node = createAssistantElement(msg);
      updateAssistantElement(node, msg, opts);
    }
    node.dataset.index = String(index);
    el.messages.appendChild(node);
    return node;
  }

  function renderMessages() {
    const conv = currentConv();
    el.messages.innerHTML = '';
    conv.messages.forEach((msg, i) => {
      const isLast = i === conv.messages.length - 1;
      const streaming = Boolean(msg.streaming) && isLast;
      appendMessageElement(msg, i, { streaming, isLast });
    });
  }

  function renderChat() {
    renderWelcome();
    renderMessages();
    renderComposerMeta();
  }

  function renderAll() {
    renderNav();
    renderSidebarList();
    renderModelChip();
    renderComposerMeta();
    renderWelcome();
    if (!state.streaming) renderMessages();
    renderModelsView();
    renderModelSwitcher();
    renderDrawerContent();
    renderStatusIndicators();
  }

  function setStreamingUi(streaming) {
    state.streaming = streaming;
    el.sendBtn.hidden = streaming;
    el.stopBtn.hidden = !streaming;
    el.modelChip.disabled = streaming;
    renderTopbarTitle();
  }

  function stopGeneration() {
    if (!state.abort) return;
    const ac = state.abort;
    state.abort = null;
    ac.abort();
    setStreamingUi(false);
    renderModelsView();
    renderModelSwitcher();
    renderDrawerContent();
  }

  function chooseModel(id, { closeSwitcher: shouldClose = false } = {}) {
    if (state.streaming) {
      showToast('正在生成回复，请先停止或等待完成', 'error');
      return;
    }
    if (!state.models.some((m) => m.id === id)) {
      showToast('该模型不可用或已下线', 'error');
      return;
    }
    const conv = currentConv();
    const info = getModelInfo(id);
    if (conv.model === id) {
      if (!shouldClose) showToast(`当前已在使用 ${info.name}`);
    } else {
      conv.model = id;
      conv.updatedAt = Date.now();
      saveConversations();
      showToast(`已切换至 ${info.name}`, 'success');
    }
    if (shouldClose) closeSwitcher();
    renderAll();
  }

  function startNewChatWithModel(modelId) {
    stopGeneration();
    const conv = blankConversation(modelId);
    state.conversations.unshift(conv);
    state.currentId = conv.id;
    state.currentView = 'chat';
    state.switcherOpen = false;
    saveConversations();
    closeDrawer();
    closeSidebar();
    renderAll();
    showToast(`已新建对话 · ${getModelInfo(conv.model).name}`, 'success');
    el.input.focus();
  }

  function createConversation() {
    stopGeneration();
    const conv = blankConversation(currentConv().model);
    state.conversations.unshift(conv);
    state.currentId = conv.id;
    state.currentView = 'chat';
    state.switcherOpen = false;
    saveConversations();
    closeDrawer();
    closeSidebar();
    renderAll();
    el.input.focus();
  }

  function switchView(view) {
    if (state.currentView === view) {
      closeSidebar();
      return;
    }
    state.currentView = view;
    state.switcherOpen = false;
    closeSidebar();
    renderAll();
    if (view === 'chat' && !state.streaming) el.input.focus();
  }

  /* ================= Chat actions ================= */
  function autoResize() {
    el.input.style.height = 'auto';
    el.input.style.height = `${Math.min(el.input.scrollHeight, 190)}px`;
  }

  function isNearBottom() {
    return el.chatScroll.scrollHeight - el.chatScroll.scrollTop - el.chatScroll.clientHeight < 120;
  }

  function scrollToBottom(force = false) {
    if (force || state.stickToBottom) {
      el.chatScroll.scrollTop = el.chatScroll.scrollHeight;
    }
  }

  async function copyText(text) {
    if (!text) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
      return ok;
    }
  }

  function buildHistory(conv) {
    const messages = [];
    const sys = state.settings.systemPrompt.trim();
    if (sys) messages.push({ role: 'system', content: sys });
    for (const m of conv.messages) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      if (m.role === 'assistant' && !m.content) continue;
      messages.push({ role: m.role, content: m.content });
    }
    return messages;
  }

  async function generateReply(conv) {
    const messages = buildHistory(conv);
    if (!messages.some((m) => m.role === 'user')) return;

    const startTs = Date.now();
    const assistant = {
      role: 'assistant',
      content: '',
      reasoning: '',
      model: conv.model,
      usage: null,
      finish_reason: null,
      streaming: true,
      ts: Date.now(),
      _startedAt: startTs,
    };
    conv.messages.push(assistant);
    conv.updatedAt = Date.now();
    const assistantIndex = conv.messages.length - 1;
    const assistantEl = appendMessageElement(assistant, assistantIndex, { streaming: true, isLast: true });
    state.activeEl = assistantEl;
    state.stickToBottom = true;
    state.switcherOpen = false;
    scrollToBottom(true);
    setStreamingUi(true);
    renderModelSwitcher();

    const ac = new AbortController();
    state.abort = ac;

    let rafPending = false;
    const scheduleRender = () => {
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        updateAssistantElement(assistantEl, assistant, {
          streaming: assistant.streaming,
          isLast: conv.messages.length - 1 === assistantIndex,
        });
        scrollToBottom();
      });
    };

    const handleEvent = (data) => {
      let ev;
      try {
        ev = JSON.parse(data);
      } catch {
        return;
      }
      if (ev.type === 'model' && ev.model) assistant.model = ev.model;
      else if (ev.type === 'reasoning' && ev.delta) assistant.reasoning += ev.delta;
      else if (ev.type === 'content' && ev.delta) assistant.content += ev.delta;
      else if (ev.type === 'usage' && ev.usage) assistant.usage = ev.usage;
      else if (ev.type === 'done') {
        if (ev.model) assistant.model = ev.model;
        if (ev.usage) assistant.usage = ev.usage;
        assistant.finish_reason = ev.finish_reason || null;
      } else if (ev.type === 'error') {
        assistant.error = ev.message || '模型响应出错';
      }
    };

    const elapsedTimer = setInterval(() => {
      if (assistant.streaming) scheduleRender();
    }, 400);

    try {
      const headers = { 'Content-Type': 'application/json' };
      if (state.accessKey) headers['X-WebUI-Key'] = state.accessKey;
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: conv.model,
          messages,
          max_tokens: state.settings.maxTokens,
          temperature: state.settings.temperature,
        }),
        signal: ac.signal,
      });

      if (!res.ok) {
        let message = `请求失败（HTTP ${res.status}）`;
        try {
          const j = await res.json();
          if (j?.error?.message) message = j.error.message;
        } catch {
          /* ignore */
        }
        if (res.status === 401) {
          message = '需要访问密钥：请在“参数与状态”面板中填写 WEBUI_KEY';
          openDrawer();
        }
        throw new Error(message);
      }
      if (!res.body) throw new Error('浏览器不支持流式响应');

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split('\n\n');
        buffer = chunks.pop() ?? '';
        for (const chunk of chunks) {
          const line = chunk.split('\n').find((l) => l.startsWith('data:'));
          if (!line) continue;
          handleEvent(line.slice(5).trim());
        }
        scheduleRender();
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const chunk of buffer.split('\n\n')) {
          const line = chunk.split('\n').find((l) => l.startsWith('data:'));
          if (line) handleEvent(line.slice(5).trim());
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        assistant.stopped = true;
      } else {
        assistant.error = err?.message || '请求失败，请稍后重试';
      }
    } finally {
      clearInterval(elapsedTimer);
      assistant.streaming = false;
      const failed = Boolean(assistant.error);
      if (failed) {
        recordModelFailure(conv.model, assistant.error);
        showToast(assistant.error, 'error');
      } else if (!assistant.stopped) {
        clearModelFailure(conv.model);
        recordModelSuccess(conv.model, Date.now() - startTs);
        applyChatProbe(conv.model, assistant.model, Date.now() - startTs);
      }
      updateAssistantElement(assistantEl, assistant, { streaming: false, isLast: true });
      saveConversations();
      renderSidebarList();

      if (state.abort === ac) {
        state.abort = null;
        setStreamingUi(false);
        renderModelsView();
        renderModelSwitcher();
        renderDrawerContent();
        renderStatusIndicators();
        if (conv.id === state.currentId) {
          state.activeEl = null;
          el.modelChipIcon.textContent = modelInitial(conv.model);
          el.modelChipName.textContent = getModelInfo(conv.model).name;
          renderTopbarTitle();
          scrollToBottom();
        }
      } else if (state.activeEl === assistantEl) {
        state.activeEl = null;
      }
    }
  }

  function sendMessage(rawText) {
    if (state.streaming) return;
    const text = String(rawText ?? el.input.value).trim();
    if (!text) {
      el.input.focus();
      return;
    }
    const conv = currentConv();
    if (!conv.messages.length) {
      conv.title = text.replace(/\s+/g, ' ').slice(0, 28) + (text.length > 28 ? '…' : '');
    }
    const userMsg = { role: 'user', content: text, ts: Date.now() };
    conv.messages.push(userMsg);
    conv.updatedAt = Date.now();
    el.welcome.hidden = true;
    appendMessageElement(userMsg, conv.messages.length - 1);
    renderTopbarTitle();
    renderSidebarList();
    saveConversations();

    el.input.value = '';
    autoResize();
    state.stickToBottom = true;
    scrollToBottom(true);
    generateReply(conv);
  }

  function regenerateLast() {
    if (state.streaming) return;
    const conv = currentConv();
    const last = conv.messages[conv.messages.length - 1];
    if (!last || last.role !== 'assistant') return;
    conv.messages.pop();
    renderMessages();
    renderWelcome();
    generateReply(conv);
  }

  function clearCurrentConversation() {
    const conv = currentConv();
    if (!conv.messages.length) {
      showToast('当前对话已经是空的');
      return;
    }
    stopGeneration();
    conv.messages = [];
    conv.title = '新对话';
    conv.updatedAt = Date.now();
    saveConversations();
    renderAll();
    showToast('当前对话已清空', 'success');
  }

  /* ================= Loading config & models ================= */
  async function loadConfig() {
    try {
      const res = await fetch('/api/config', { cache: 'no-store' });
      if (!res.ok) throw new Error('config failed');
      const cfg = await res.json();
      state.config = {
        ...FALLBACK_CONFIG,
        ...cfg,
        defaults: { ...FALLBACK_CONFIG.defaults, ...(cfg.defaults || {}) },
      };
      if (!localStorage.getItem(SETTINGS_KEY)) {
        state.settings.maxTokens = state.config.defaults.maxTokens;
        state.settings.temperature = state.config.defaults.temperature;
      }
    } catch {
      state.config = FALLBACK_CONFIG;
    }
  }

  async function loadModels(forceRefresh = false) {
    state.modelsLoading = true;
    state.modelsError = '';
    renderModelsView();
    renderWelcome();
    renderModelSwitcher();
    renderStatusIndicators();

    let ok = false;
    try {
      const res = await fetch(`/api/models${forceRefresh ? '?refresh=1' : ''}`, { cache: 'no-store' });
      if (!res.ok) {
        let message = `加载失败（HTTP ${res.status}）`;
        try {
          const errBody = await res.json();
          if (errBody?.error?.message) message = errBody.error.message;
        } catch {
          /* ignore error body */
        }
        throw new Error(message);
      }
      const data = await res.json();
      const rawList = Array.isArray(data?.data) ? data.data : [];
      const list = rawList.map(normalizeModel).filter((m) => m.id);
      if (!list.length) throw new Error('模型服务未返回可用模型');
      state.catalogMeta = data?.catalog && typeof data.catalog === 'object' ? data.catalog : null;
      state.models = list;
      state.probes = {};
      for (const raw of rawList) {
        if (raw && typeof raw === 'object' && typeof raw.id === 'string' && raw.probe) {
          state.probes[raw.id] = raw.probe;
        }
      }
      state.modelsLoading = false;
      state.modelsError = '';
      ensureSelectionValid();
      ok = true;
    } catch (e) {
      state.modelsLoading = false;
      const message = e?.message && !/failed to fetch/i.test(e.message)
        ? e.message
        : '无法获取模型列表，请检查服务连接后重试';
      if (!state.models.length) {
        state.modelsError = message;
      } else {
        showToast(`刷新模型列表失败：${message}`, 'error');
      }
      ok = false;
    }
    renderAll();
    return ok;
  }

  /* ================= Model probing ================= */
  function renderProbeUi() {
    const counts = probeCounts();
    const running = state.probe.running;
    const latest = lastProbeTime();

    el.probeAll.disabled = running || state.modelsLoading || !state.models.length;
    el.probeAll.textContent = running ? '探测中…' : '探测全部模型';
    el.probeStop.hidden = !running;

    if (running) {
      const currentName = state.probe.current ? getModelInfo(state.probe.current).name : '';
      el.probeStatusText.textContent = `正在探测 ${currentName}（${state.probe.done}/${state.probe.total}）`;
    } else if (counts.probed) {
      el.probeStatusText.textContent = `已探测 ${counts.probed}/${counts.total}`;
    } else {
      el.probeStatusText.textContent = '尚未探测';
    }

    const pct = running
      ? (state.probe.total ? (state.probe.done / state.probe.total) * 100 : 0)
      : counts.probed
        ? 100
        : 0;
    el.probeProgressBar.style.width = `${Math.min(100, Math.max(0, pct))}%`;

    const head = running ? '进行中' : latest ? `最近探测 ${formatClock(latest)}` : '未探测';
    el.probeMeta.textContent = `${head} · 可用 ${counts.ok} · 不可用 ${counts.bad} · 未探测 ${counts.unprobed} · 累计对话 ${totalRequests()} 次`;
  }

  async function probeModels(ids) {
    const list = [...new Set((ids || []).filter(Boolean))];
    if (!list.length || state.probe.running) return;

    const ac = new AbortController();
    state.probe = { running: true, total: list.length, done: 0, current: null, abort: ac };
    renderProbeUi();
    renderModelsView();

    let stopped = false;
    for (const id of list) {
      if (ac.signal.aborted) {
        stopped = true;
        break;
      }
      state.probe.current = id;
      renderProbeUi();
      renderModelsView();
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (state.accessKey) headers['X-WebUI-Key'] = state.accessKey;
        const res = await fetch('/api/models/probe', {
          method: 'POST',
          headers,
          body: JSON.stringify({ ids: [id] }),
          signal: ac.signal,
        });
        if (!res.ok) {
          let message = `探测失败（HTTP ${res.status}）`;
          try {
            const j = await res.json();
            if (j?.error?.message) message = j.error.message;
          } catch {
            /* ignore */
          }
          if (res.status === 401) {
            message = '需要访问密钥：请在“参数与状态”面板中填写 WEBUI_KEY';
            openDrawer();
          }
          throw new Error(message);
        }
        const data = await res.json();
        for (const r of data?.data || []) {
          if (r && typeof r.id === 'string') state.probes[r.id] = r;
        }
      } catch (e) {
        if (e?.name === 'AbortError') {
          stopped = true;
          break;
        }
        showToast(`${getModelInfo(id).name}：${e?.message || '探测失败'}`, 'error');
      }
      state.probe.done += 1;
      renderProbeUi();
      renderModelsView();
      renderModelSwitcher();
      renderDrawerContent();
    }

    state.probe = { running: false, total: 0, done: 0, current: null, abort: null };
    renderProbeUi();
    renderModelsView();
    renderModelSwitcher();
    renderDrawerContent();
    renderWelcome();

    const counts = probeCounts();
    if (stopped) showToast('探测已停止');
    else showToast(`探测完成：可用 ${counts.ok}，不可用 ${counts.bad}`, counts.bad ? 'error' : 'success');
  }

  /* ================= Toast / sidebar / drawer controls ================= */
  function showToast(text, tone = 'info') {
    el.toast.textContent = text;
    el.toast.className = `toast show${tone === 'success' ? ' success' : tone === 'error' ? ' error' : ''}`;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.toast.className = 'toast';
    }, tone === 'error' ? 3600 : 2200);
  }

  function openSidebar() {
    el.sidebar.classList.add('open');
    el.backdrop.classList.add('show');
  }

  function closeSidebar() {
    el.sidebar.classList.remove('open');
    el.backdrop.classList.remove('show');
  }

  /* ================= Event binding ================= */
  function bindEvents() {
    el.newChat.addEventListener('click', createConversation);
    el.menuBtn.addEventListener('click', openSidebar);
    el.sidebarClose.addEventListener('click', closeSidebar);
    el.backdrop.addEventListener('click', closeSidebar);
    el.navChat.addEventListener('click', () => switchView('chat'));
    el.navModels.addEventListener('click', () => switchView('models'));
    el.welcomeModelLink.addEventListener('click', () => switchView('models'));

    el.convSearch.addEventListener('input', () => {
      state.convQuery = el.convSearch.value;
      renderSidebarList();
    });
    el.convSearchClear.addEventListener('click', () => {
      state.convQuery = '';
      el.convSearch.value = '';
      renderSidebarList();
      el.convSearch.focus();
    });

    el.modelChip.addEventListener('click', () => {
      if (state.switcherOpen) closeSwitcher();
      else openSwitcher();
    });
    el.switcherClose.addEventListener('click', closeSwitcher);
    el.switcherSearch.addEventListener('input', () => {
      state.switcherQuery = el.switcherSearch.value;
      renderModelSwitcher();
    });
    el.switcherList.addEventListener('click', (ev) => {
      const item = ev.target.closest('.switcher-item');
      if (!item) return;
      chooseModel(item.dataset.id, { closeSwitcher: true });
    });
    el.switcherAll.addEventListener('click', () => {
      state.switcherOpen = false;
      state.currentView = 'models';
      renderAll();
      setTimeout(() => el.modelSearch.focus(), 0);
    });

    document.addEventListener('click', (ev) => {
      if (!state.switcherOpen) return;
      const wrap = el.modelChip.closest('.model-switch-wrap');
      if (wrap && !wrap.contains(ev.target)) closeSwitcher();
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        if (state.switcherOpen) closeSwitcher();
        else if (state.drawerOpen) closeDrawer();
        else closeSidebar();
      }
    });

    el.clearBtn.addEventListener('click', clearCurrentConversation);
    el.settingsBtn.addEventListener('click', openDrawer);
    el.drawerClose.addEventListener('click', closeDrawer);
    el.drawerBackdrop.addEventListener('click', closeDrawer);
    el.settingsSave.addEventListener('click', saveSettingsFromDrawer);
    el.settingsReset.addEventListener('click', resetSettingsForm);
    el.temperature.addEventListener('input', () => {
      el.tempValue.textContent = Number(el.temperature.value).toFixed(1);
    });
    el.drawerModelCard.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-action]');
      if (!btn) return;
      if (btn.dataset.action === 'probe-model') {
        probeModels([currentConv().model]);
      } else if (btn.dataset.action === 'new-chat') {
        closeDrawer();
        createConversation();
      } else if (btn.dataset.action === 'switch-model') {
        closeDrawer();
        switchView('models');
      }
    });

    el.modelSearch.addEventListener('input', () => {
      state.modelQuery = el.modelSearch.value;
      renderModelsView();
    });
    el.modelSearchClear.addEventListener('click', () => {
      state.modelQuery = '';
      el.modelSearch.value = '';
      renderModelsView();
      el.modelSearch.focus();
    });
    el.filterChips.addEventListener('click', (ev) => {
      const chip = ev.target.closest('.filter-chip');
      if (!chip) return;
      state.modelFilter = chip.dataset.filter || 'all';
      renderModelsView();
    });
    el.statusFilter.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.seg-btn');
      if (!btn) return;
      state.statusFilter = btn.dataset.status || 'all';
      renderModelsView();
    });
    el.probeAll.addEventListener('click', () => {
      probeModels(state.models.map((m) => m.id));
    });
    el.probeStop.addEventListener('click', () => {
      state.probe.abort?.abort();
    });
    el.modelsGrid.addEventListener('click', (ev) => {
      const card = ev.target.closest('.model-card');
      if (!card) return;
      const id = card.dataset.id;
      if (ev.target.closest('.probe-model-btn')) {
        probeModels([id]);
      } else if (ev.target.closest('.use-model-btn')) {
        chooseModel(id);
      } else if (ev.target.closest('.new-with-model-btn')) {
        startNewChatWithModel(id);
      }
    });
    el.modelsClearFilters.addEventListener('click', () => {
      state.modelQuery = '';
      state.modelFilter = 'all';
      state.statusFilter = 'all';
      el.modelSearch.value = '';
      renderModelsView();
      el.modelSearch.focus();
    });
    el.modelsRetry.addEventListener('click', async () => {
      el.modelsRetry.disabled = true;
      el.modelsRetry.textContent = '加载中…';
      await loadModels(true);
      el.modelsRetry.disabled = false;
      el.modelsRetry.textContent = '重新加载';
    });
    el.refreshModels.addEventListener('click', async () => {
      if (state.modelsLoading) return;
      el.refreshModels.disabled = true;
      const ok = await loadModels(true);
      el.refreshModels.disabled = false;
      if (ok) showToast('模型列表已刷新', 'success');
    });

    el.sendBtn.addEventListener('click', () => sendMessage());
    el.stopBtn.addEventListener('click', () => {
      stopGeneration();
      showToast('正在停止生成…');
    });
    el.input.addEventListener('input', autoResize);
    el.input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        sendMessage();
      }
    });
    el.chatScroll.addEventListener('scroll', () => {
      state.stickToBottom = isNearBottom();
    });

    el.welcome.addEventListener('click', (ev) => {
      const card = ev.target.closest('.prompt-card');
      if (!card) return;
      const prompt = card.dataset.prompt || '';
      sendMessage(prompt);
    });

    el.messages.addEventListener('click', async (ev) => {
      const copyBtn = ev.target.closest('.copy-msg');
      if (copyBtn) {
        const msgEl = copyBtn.closest('.msg');
        const idx = Number(msgEl?.dataset.index);
        const conv = currentConv();
        const msg = conv.messages[idx];
        if (msg && (await copyText(msg.content))) showToast('已复制回复', 'success');
        return;
      }
      const regenBtn = ev.target.closest('.regen-msg');
      if (regenBtn) {
        regenerateLast();
        return;
      }
      const codeBtn = ev.target.closest('.code-copy');
      if (codeBtn) {
        const code = codeBtn.closest('.code-block')?.querySelector('pre code')?.textContent || '';
        if (await copyText(code)) {
          const old = codeBtn.textContent;
          codeBtn.textContent = '已复制';
          setTimeout(() => {
            codeBtn.textContent = old;
          }, 1200);
        }
      }
    });

    el.retryHealth.addEventListener('click', () => checkHealth(false));
    window.addEventListener('beforeunload', () => {
      if (state.abort) state.abort.abort();
    });
  }

  async function init() {
    bindEvents();
    await loadConfig();
    loadConversations();
    ensureSelectionValid();
    renderAll();
    checkHealth(true);
    await loadModels();
    setInterval(() => checkHealth(true), 30000);
    el.input.focus();
  }

  init();
})();
