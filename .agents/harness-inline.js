
(function () {
  var api = window.harnessAPI || {};

  var stream = document.getElementById('stream');
  // 代码块复制按钮：委托绑一次（流式每帧重建 innerHTML 也不会丢监听）
  bindCodeCopyDelegation(stream);
  var empty = document.getElementById('empty');
  var input = document.getElementById('input');
  var sendBtn = document.getElementById('send');
  var statusEl = document.getElementById('status');
  var statusText = document.getElementById('status-text');
  var btnWeb = document.getElementById('btn-web');

  var BT = String.fromCharCode(96);
  var FENCE = BT + BT + BT;
  var toolSeq = 0;
  // 当前流式中的助手消息节点
  var cur = null;
  // 真截断：待完成状态（{ newText, history, oldSid }）；截断请求发出后、新会话到达前暂存。
  // 落地 localStorage：harness 页面若在截断中途重载，迁移历史不丢。
  var pendingTruncate = null;
  var truncateTimer = null;  // 截断超时兜底定时器
  var PENDING_TRUNCATE_KEY = 'cuckoo-harness-pending-truncate';
  function savePendingTruncate(p) {
    pendingTruncate = p;
    try { localStorage.setItem(PENDING_TRUNCATE_KEY, p ? JSON.stringify(p) : 'null'); } catch (e) { /* ignore */ }
  }
  function loadPendingTruncate() {
    try { pendingTruncate = JSON.parse(localStorage.getItem(PENDING_TRUNCATE_KEY) || 'null'); } catch (e) { pendingTruncate = null; }
  }
  function clearPendingTruncate() {
    pendingTruncate = null;
    try { localStorage.removeItem(PENDING_TRUNCATE_KEY); } catch (e) { /* ignore */ }
  }

  // ===== 对话历史持久化（localStorage，刷新/重开不丢）=====
  var HIST_BASE = 'cuckoo-harness-history-v1';
  var currentSessionId = '';
  var history = [];
  var apiTransportMode = false;
  // API 窗口/profile/session 不同 → 同一 sid='api' 的本地历史/计划/目标都必须隔离
  var apiProfileId = '';
  var apiSessionId = '';
  function apiScopeSuffix(sid) {
    if (!(apiTransportMode && apiProfileId && sid)) return '';
    return ':' + apiProfileId + (apiSessionId ? ':' + apiSessionId : '');
  }
  /** 当前 API 会话的本地作用域 key（planBySession 等内存 Map 也按它隔离） */
  function scopedSessionKey() {
    return currentSessionId + (apiTransportMode && apiSessionId ? ':' + apiSessionId : '');
  }
  /** 切换 API 窗口的 UI 形态：网页模式/附件入口不适用于 API（没有真实网页） */
  function applyApiTransportMode(on, profileId) {
    var wasApi = apiTransportMode;
    apiTransportMode = !!on;
    if (typeof profileId === 'string') apiProfileId = on ? profileId : '';
    if (!apiTransportMode) apiSessionId = '';
    document.body.classList.toggle('ck-api-mode', apiTransportMode);
    var hintEl = document.getElementById('brand-hint');
    if (hintEl) hintEl.textContent = apiTransportMode ? 'API 模式按窗口隔离，会话可切换' : '网页模式自动注入系统提示词';
    if (apiTransportMode && !wasApi) setApiSessionMenuOpen(true);
    if (!apiTransportMode && wasApi) setApiSessionMenuOpen(false);
    if (apiTransportMode && typeof loadApiTransportForm === 'function') loadApiTransportForm();
  }

  // ===== API 多会话列表（仅 API 模式；网页模式完全不出现）=====
  function apiSessionBusy() {
    return !!(generating || (typeof toolRunningCount === 'number' && toolRunningCount > 0));
  }
  function fmtSessionTime(ts) {
    var n = Number(ts) || 0;
    if (!n) return '';
    var d = new Date(n);
    var now = new Date();
    var sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    function p(v) { return (v < 10 ? '0' : '') + v; }
    return sameDay ? (p(d.getHours()) + ':' + p(d.getMinutes())) : ((d.getMonth() + 1) + '-' + d.getDate());
  }
  function updateApiSessionLabel() {
    if (!apiSessionEls.label) return;
    apiSessionEls.label.textContent = '会话';
  }
  function renderApiSessionList() {
    if (!apiSessionEls.list) return;
    apiSessionEls.list.innerHTML = '';
    var rows = 0;
    for (var i = 0; i < apiSessionList.length; i++) {
      (function (meta) {
        rows++;
        var row = document.createElement('div');
        row.className = 'api-session-row' + (meta.id === apiSessionId ? ' active' : '');
        var open = document.createElement('button');
        open.type = 'button';
        open.className = 'api-session-open';
        open.setAttribute('aria-label', '切换到该会话');
        var title = document.createElement('span');
        title.className = 'api-session-title';
        title.textContent = String(meta.title || '新对话');
        var sub = document.createElement('span');
        sub.className = 'api-session-meta';
        sub.textContent = '更新 ' + fmtSessionTime(meta.updatedAt) + (meta.messageCount ? (' · ' + meta.messageCount + ' 条') : '');
        open.appendChild(title);
        open.appendChild(sub);
        open.addEventListener('click', function () { switchApiSession(meta.id); });
        var del = document.createElement('button');
        del.type = 'button';
        del.className = 'api-session-del';
        del.setAttribute('aria-label', '删除该会话');
        del.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5h10M6.5 4.5V3.2h3v1.3M5.2 4.5l.6 8.3h4.4l.6-8.3"/></svg>';
        del.addEventListener('click', function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          deleteApiSession(meta.id, meta.title);
        });
        row.appendChild(open);
        row.appendChild(del);
        apiSessionEls.list.appendChild(row);
      })(apiSessionList[i]);
    }
    if (apiSessionEls.empty) apiSessionEls.empty.hidden = rows > 0;
    updateApiSessionLabel();
  }
  function setApiSessionMenuOpen(open) {
    apiSessionMenuOpen = !!open;
    document.body.classList.toggle('ck-api-sidebar-open', apiSessionMenuOpen && apiTransportMode);
    if (!apiSessionEls.menu) return;
    apiSessionEls.menu.hidden = !apiSessionMenuOpen;
    if (apiSessionMenuOpen) refreshApiSessionList();
  }
  function refreshApiSessionList() {
    if (!apiTransportMode || !window.harnessAPI || typeof window.harnessAPI.listApiSessions !== 'function') return;
    try {
      window.harnessAPI.listApiSessions().then(function (r) {
        if (!apiTransportMode || !r || !r.success) return;
        apiSessionList = Array.isArray(r.sessions) ? r.sessions : [];
        renderApiSessionList();
      }).catch(function () { /* ignore */ });
    } catch (e) { /* ignore */ }
  }
  function clearSessionLocalState(sessionId) {
    var suffix = ':' + apiProfileId + ':' + sessionId;
    try {
      localStorage.removeItem(HIST_BASE + ':api' + suffix);
      localStorage.removeItem(PLAN_KEY + ':api' + suffix);
      localStorage.removeItem(GOAL_KEY + ':api' + suffix);
    } catch (e) { /* ignore */ }
    try { delete planBySession['api:' + sessionId]; } catch (e) { /* ignore */ }
  }
  function switchApiSession(sessionId) {
    if (!apiTransportMode || !sessionId) return;
    if (apiSessionBusy()) {
      if (apiSessionEls.label) {
        apiSessionEls.label.textContent = '任务运行中';
        setTimeout(updateApiSessionLabel, 1600);
      }
      return;
    }
    if (sessionId === apiSessionId) return;
    var token = ++apiSessionSwitchToken;
    try {
      window.harnessAPI.selectApiSession(sessionId).then(function (r) {
        if (token !== apiSessionSwitchToken) return;
        if (!r || !r.success) {
          appendToast('切换会话失败');
          return;
        }
        // 左侧栏保持展开；onSessionChanged 会先用旧作用域落盘，再切到新 session 读历史
        onSessionChanged('api', 'api-key', apiProfileId, String(r.sessionId || sessionId), true);
        updateApiSessionLabel();
        refreshApiSessionList();
      }).catch(function () { appendToast('切换会话失败'); });
    } catch (e) { /* ignore */ }
  }
  function deleteApiSession(sessionId, title) {
    if (!apiTransportMode || !sessionId) return;
    if (apiSessionBusy()) {
      if (apiSessionEls.label) { apiSessionEls.label.textContent = '任务运行中'; setTimeout(updateApiSessionLabel, 1600); }
      return;
    }
    var label = '删除会话「' + String(title || '新对话') + '」？';
    var confirmed = true;
    try { confirmed = window.confirm(label); } catch (e) { confirmed = true; }
    if (!confirmed) return;
    try {
      window.harnessAPI.deleteApiSession(sessionId).then(function (r) {
        if (!r || !r.success) {
          appendToast('删除会话失败');
          return;
        }
        var active = String(r.activeSessionId || '');
        if (active && active !== apiSessionId) {
          // 先切正文（onSessionChanged 会按旧作用域落盘），再清掉被删会话的本地存档
          onSessionChanged('api', 'api-key', apiProfileId, active, true);
          clearSessionLocalState(sessionId);
        } else {
          clearSessionLocalState(sessionId);
        }
        refreshApiSessionList();
      }).catch(function () { appendToast('删除会话失败'); });
    } catch (e) { /* ignore */ }
  }
  // 注意：apiSessionEls 的赋值在本脚本后半段，事件绑定必须等它初始化后再做。
  // API 升级迁移：旧版历史只在 harness localStorage，主进程会话快照是空的。
  // 首次进入 API 会话时把 user/assistant 正文同步过去；工具卡与思考不进入模型上下文。
  var apiHistoryImportKey = '';
  function syncApiHistoryToRuntime() {
    if (!apiTransportMode || !window.harnessAPI || typeof window.harnessAPI.importApiHistory !== 'function') return;
    var key = histKey();
    if (key === apiHistoryImportKey) return;
    apiHistoryImportKey = key;
    var items = [];
    for (var i = Math.max(0, history.length - 120); i < history.length; i++) {
      var e = history[i];
      if (!e || (e.t !== 'user' && e.t !== 'assistant')) continue;
      var text = String(e.text == null ? '' : e.text).trim();
      if (text) items.push({ t: e.t, text: text });
    }
    if (!items.length) return;
    try {
      window.harnessAPI.importApiHistory(items).then(function (r) {
        if (r && r.imported) console.log('[Cuckoo Harness] 已迁移 ' + r.count + ' 条旧历史到 API 上下文');
      }).catch(function () { /* ignore */ });
    } catch (e) { /* ignore */ }
  }
  // API 模式重启：主进程已从磁盘恢复模型上下文，但 harness 的 localStorage 可能是空的
  //（尤其是切窗口/清过页面缓存）。这里从主进程取回正文补 UI，避免"模型记得、界面空白"。
  var apiHistoryRestoreKey = '';
  function restoreApiHistoryFromRuntime() {
    if (!apiTransportMode || !window.harnessAPI || typeof window.harnessAPI.getApiHistory !== 'function') return;
    var key = histKey();
    if (key === apiHistoryRestoreKey) return;
    apiHistoryRestoreKey = key;
    try {
      window.harnessAPI.getApiHistory().then(function (r) {
        if (key !== histKey()) return;
        if (!r || !r.success || !Array.isArray(r.items) || !r.items.length) return;
        if (history.length) return;
        history = r.items.map(function (it) {
          return { t: it.t === 'assistant' ? 'assistant' : 'user', text: String(it.text == null ? '' : it.text) };
        });
        saveHist();
        restoreHist();
        scrollBottom(true);
        syncApiHistoryToRuntime();
      }).catch(function () { /* ignore */ });
    } catch (e) { /* ignore */ }
  }
  function histKeyOf(sid) { return HIST_BASE + (sid ? ':' + sid : '') + apiScopeSuffix(sid); }
  function histKey() { return histKeyOf(currentSessionId); }
  function loadHist() {
    try {
      var raw = localStorage.getItem(histKey());
      if (raw == null && currentSessionId) {
        // 回退：优先旧的“本 profile 单会话”key，再回退全局旧 key；绝不把别的 profile 历史拿过来。
        var legacy = localStorage.getItem(HIST_BASE);
        var legacyProfileApi = (apiTransportMode && apiProfileId && currentSessionId === 'api')
          ? localStorage.getItem(HIST_BASE + ':api:' + apiProfileId) : null;
        var legacyApi = (apiTransportMode && currentSessionId === 'api') ? localStorage.getItem(HIST_BASE + ':api') : null;
        if (legacy == null || (legacy === '[]' && (legacyProfileApi != null || legacyApi != null))) {
          legacy = legacyProfileApi != null ? legacyProfileApi : legacyApi;
        }
        if (legacy != null) { raw = legacy; try { localStorage.setItem(histKey(), legacy); } catch (e) { /* ignore */ } }
      }
      history = JSON.parse(raw || '[]') || [];
    } catch (e) { history = []; }
    // 仅在内存中滤除极端无用的空气泡（无思考、无正文的 assistant）防渲染白板，
    // 【绝不写回 localStorage】—— loadHist 读取时机不一定是正确的 currentSessionId，
    // 随意写回会造成跨会话覆盖、或把正常历史洗成空数组（实测踩过 223KB 历史被清空的坑）。
    // 渲染时的空 pre 防御统一交由 removeEmptyPres 和 renderAssistantStatic 处理。
    if (history.length) {
      history = history.filter(function (e) {
        if (e && e.t === 'assistant' && !e.text && !e.think) return false;
        return true;
      });
    }
  }
  // 单条字段截断上限（防止超大工具输出撑爆 localStorage）
  var HIST_FIELD_MAX = 6000;
  function truncHist(s) {
    s = String(s == null ? '' : s);
    return s.length > HIST_FIELD_MAX ? s.slice(0, HIST_FIELD_MAX) + '\n…[历史记录已截断]' : s;
  }
  function compactHist() {
    for (var i = 0; i < history.length; i++) {
      var e = history[i];
      if (e.text) e.text = truncHist(e.text);
      if (e.output) e.output = truncHist(e.output);
      if (e.error) e.error = truncHist(e.error);
      if (e.think) e.think = truncHist(e.think);
      if (e.code) e.code = truncHist(e.code);
    }
  }
  /** 立即全量落盘（关键路径用：会话切换 / 新对话 / 卸载前） */
  function saveHist() {
    if (_saveHistTimer) { clearTimeout(_saveHistTimer); _saveHistTimer = null; }
    try {
      if (history.length > 400) history = history.slice(-400);
      compactHist();
      try {
        localStorage.setItem(histKey(), JSON.stringify(history));
      } catch (e) {
        // 配额溢出：丢弃最旧的一半后重试，最多重试 5 次
        var tries = 0;
        while (tries < 5) {
          tries++;
          history = history.slice(Math.ceil(history.length / 2));
          try { localStorage.setItem(histKey(), JSON.stringify(history)); break; }
          catch (e2) { /* continue */ }
        }
      }
    } catch (e) { /* ignore */ }
  }
  // 节流合并：非关键路径（每次 pushHist / 工具 end）不立即落盘，
  // 500ms 窗口内合并为一次写盘，避免长会话下每帧全量 JSON.stringify + localStorage.setItem
  // 同步阻塞渲染进程主线程。
  var _saveHistTimer = null;
  function scheduleSaveHist() {
    if (_saveHistTimer) return;
    _saveHistTimer = setTimeout(function () {
      _saveHistTimer = null;
      saveHist();
    }, 500);
  }
  // 页面卸载前：把未落盘的定时写盘 flush 掉，防丢数据
  try {
    window.addEventListener('beforeunload', function () {
      if (_saveHistTimer) { clearTimeout(_saveHistTimer); _saveHistTimer = null; saveHist(); }
    });
  } catch (_) { /* ignore */ }
  function pushHist(e) {
    // 入库前先截断大字段
    if (e) {
      if (e.text) e.text = truncHist(e.text);
      if (e.output) e.output = truncHist(e.output);
      if (e.error) e.error = truncHist(e.error);
      if (e.think) e.think = truncHist(e.think);
      if (e.code) e.code = truncHist(e.code);
    }
    history.push(e);
    scheduleSaveHist(); // 节流合并，避免每次 push 都全量同步写盘
  }
  var PREFIX_SVG = '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 1l1.8 4.6L14.5 8l-4.7 2.4L8 15l-1.8-4.6L1.5 8l4.7-2.4z"/></svg>';

  // 消息动作图标（纯图标）
  var ACT_ICONS = {
    copy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/></svg>',
    check: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-6"/></svg>',
    edit: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11 2.5l2.5 2.5-8 8L2 14l1-3.5z"/></svg>',
    del: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5h10M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.5 4.5l.7 9a1.5 1.5 0 0 0 1.5 1.5h4.6a1.5 1.5 0 0 0 1.5-1.5l.7-9"/><path d="M6.5 7.5v4.5M9.5 7.5v4.5"/></svg>'
  };

  function copyTextToClipboard(text, btn) {
    if (!text) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text);
      else {
        var ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
      }
      btn.classList.add('copied');
      btn.innerHTML = ACT_ICONS.check;
      btn.setAttribute('data-tooltip', '已复制');
      setTimeout(function () {
        btn.classList.remove('copied');
        btn.innerHTML = ACT_ICONS.copy;
        btn.setAttribute('data-tooltip', '复制');
      }, 1500);
    } catch (_) {}
  }

  // 判断某个 user 消息节点是否是对话中的"最后一条用户消息"
  function isLatestUserMessage(msgEl) {
    if (!msgEl) return true;
    var next = msgEl.nextElementSibling;
    while (next) {
      if (next.classList.contains('user')) return false;
      next = next.nextElementSibling;
    }
    return true;
  }

  // 仅删除当前单轮问答（当前 user 消息及紧随其后的 assistant 节点）
  function deleteUserMessage(msgEl, histItem) {
    var toRemove = [msgEl];
    var next = msgEl.nextElementSibling;
    while (next && !next.classList.contains('user')) {
      var curNext = next;
      next = next.nextElementSibling;
      toRemove.push(curNext);
    }
    for (var i = 0; i < toRemove.length; i++) {
      if (cur && cur.el === toRemove[i]) {
        cur = null;
        resetStreamRender();
      }
      if (toRemove[i].parentNode) toRemove[i].parentNode.removeChild(toRemove[i]);
    }
    if (histItem) {
      var at = history.indexOf(histItem);
      if (at >= 0) {
        var end = at + 1;
        while (end < history.length && history[end].t !== 'user') end++;
        history.splice(at, end - at);
        saveHist();
      }
    } else {
      var t = (msgEl.querySelector('.bubble') || {}).innerText || '';
      for (var j = history.length - 1; j >= 0; j--) {
        if (history[j].t === 'user' && history[j].text === t) {
          var e2 = j + 1;
          while (e2 < history.length && history[e2].t !== 'user') e2++;
          history.splice(j, e2 - j);
          saveHist();
          break;
        }
      }
    }
    try { updateConvNav(); } catch (e) { /* ignore */ }
    // 删除后滚到底部：用户操作完应看到最新状态（最底部那一条）
    pinBottom = true;
    settleScrollBottom(true);
    var remaining = stream.querySelectorAll('.msg, .tool');
    if (!remaining.length) showEmptyState();
  }

  // 物理截断：彻底移除该消息及之后的所有后续兄弟消息（包括所有后续问答与工具调用），从此处重新接续
  function truncateUserMessage(msgEl, histItem) {
    var toRemove = [msgEl];
    var next = msgEl.nextElementSibling;
    while (next) {
      toRemove.push(next);
      next = next.nextElementSibling;
    }
    for (var i = 0; i < toRemove.length; i++) {
      if (cur && cur.el === toRemove[i]) {
        cur = null;
        resetStreamRender();
      }
      if (toRemove[i].parentNode) toRemove[i].parentNode.removeChild(toRemove[i]);
    }
    if (histItem) {
      var at = history.indexOf(histItem);
      if (at >= 0) {
        history.splice(at);
        saveHist();
      }
    } else {
      var t = (msgEl.querySelector('.bubble') || {}).innerText || '';
      for (var j = history.length - 1; j >= 0; j--) {
        if (history[j].t === 'user' && history[j].text === t) {
          history.splice(j);
          saveHist();
          break;
        }
      }
    }
    try { updateConvNav(); } catch (e) { /* ignore */ }
    var remaining = stream.querySelectorAll('.msg, .tool');
    if (!remaining.length) showEmptyState();
  }

  /** 解析「截断到第 targetUserIdx 条 user」对应的网页消息 id（该 user 之前最近一条 assistant 的 webMsgId） */
  function resolveTruncateWebMsgId(targetUserIdx) {
    if (targetUserIdx < 0) return null;
    for (var i = targetUserIdx - 1; i >= 0; i--) {
      var e = history[i];
      if (e && e.t === 'assistant') {
        return (typeof e.webMsgId === 'number') ? e.webMsgId : null;
      }
    }
    return null;
  }

  function editUserMessage(msgEl, bubbleEl, origText, histItem) {
    if (bubbleEl.querySelector('.ck-mledit')) return;
    var isLatest = isLatestUserMessage(msgEl);
    // 额外判定：最后一轮是否已完成（后面有 assistant 回复）。
    // 语义区分：
    //  - 后面有更晚的 user → 历史中间消息，改它必然要截断（不能污染后续对话）
    //  - 是最后一条 user，但后面有 assistant → 这一轮已完成，改它等价于"改历史分支"，应提供截断重发
    //  - 是最后一条 user，后面无 assistant → 刚发出去还没回复（或发送失败），重新发送即可
    var hasRepliedAfter = false;
    if (isLatest) {
      var probe = msgEl.nextElementSibling;
      while (probe) {
        if (probe.classList && probe.classList.contains('assistant')) { hasRepliedAfter = true; break; }
        probe = probe.nextElementSibling;
      }
    }

    // 进入编辑态时先移除悬浮操作条，避免遮挡与误触
    var oldActions = msgEl.querySelector('.msg-actions');
    if (oldActions && oldActions.parentNode) oldActions.parentNode.removeChild(oldActions);

    var ta = document.createElement('textarea');
    ta.className = 'ck-mledit';
    ta.value = origText;
    var bar = document.createElement('div');
    bar.className = 'msg-edit-bar';

    if (!isLatest) {
      // 历史中间消息：取消 / 填入输入框（引用） / 从此处截断重发
      // （已移除"保存修改"——只改本地不通知 AI，无实际意义）
      bar.innerHTML = '<button class="msg-edit-btn msg-edit-cancel">取消</button>' +
        '<button class="msg-edit-btn msg-edit-quote" title="将文字填入底部输入框，保留现有对话历史">填入输入框</button>' +
        '<button class="msg-edit-btn msg-edit-truncate danger" title="丢弃此消息之后的所有对话，从此处重新接续生成">从此处截断重发</button>';
    } else if (hasRepliedAfter) {
      // 最后一轮已完成（后面有 assistant）：改这条等价于"改历史分支"，必须截断重发
      // （已移除"仅保存"——它只改本地，AI 服务端上下文不变，用户看着改了但 AI 不知道，无实际意义）
      bar.innerHTML = '<button class="msg-edit-btn msg-edit-cancel">取消</button>' +
        '<button class="msg-edit-btn msg-edit-truncate danger" title="丢弃这条提问及其回答，从此处重新接续生成">从此处截断重发</button>';
    } else {
      // 真正的最后一条待发送消息（还没回复）：取消 / 重新发送
      bar.innerHTML = '<button class="msg-edit-btn msg-edit-cancel">取消</button>' +
        '<button class="msg-edit-btn msg-edit-save primary" title="修改本条提问并重新向 AI 发送">重新发送</button>';
    }

    bubbleEl.innerHTML = '';
    bubbleEl.appendChild(ta);
    bubbleEl.appendChild(bar);
    autoGrowTextarea(ta);
    ta.focus();
    try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) { /* ignore */ }

    function cancel() {
      bubbleEl.innerHTML = esc(origText) + renderBubbleChips(msgEl.__ckChips);
      attachUserActions(msgEl, bubbleEl, function () { return origText; }, histItem);
    }
    // 注：曾实现 doSaveOnly（"仅保存"/"保存修改"）——只改 DOM + localStorage，
    // 但 AI 服务端上下文不变，用户改了 AI 也不知道，无实际意义，已移除。
    // 想改内容让 AI 知道 → 用"从此处截断重发"；待发送消息 → 用"重新发送"。
    function doSubmitLatest() {
      var newText = ta.value.trim();
      if (!newText || newText === origText) { cancel(); return; }
      deleteUserMessage(msgEl, histItem);
      input.value = newText;
      send();
    }
    function doQuote() {
      var newText = ta.value.trim();
      cancel();
      input.value = newText || origText;
      input.focus();
    }
    function doTruncate() {
      var newText = ta.value.trim();
      if (!newText) { cancel(); return; }
      var targetIdx = histItem ? history.indexOf(histItem) : -1;
      var webMsgId = resolveTruncateWebMsgId(targetIdx);

      // 1. 若网页端具备精准截断条件，走底层跨会话分支
      if (targetIdx >= 0 && webMsgId != null && api.truncate) {
        var kept = history.slice(0, targetIdx);
        kept.push({ t: 'user', text: newText });
        savePendingTruncate({ newText: newText, history: kept, oldSid: currentSessionId });
        cancel();
        input.value = '';
        setStatus('截断中…', 'busy');
        if (truncateTimer) clearTimeout(truncateTimer);
        truncateTimer = setTimeout(function () {
          if (!pendingTruncate) return;
          clearPendingTruncate();
          setStatus('就绪', 'ready');
          appendSystem('截断超时：未收到新会话，已取消。可重试或手动处理。');
        }, 45000);
        api.truncate({ webMsgId: webMsgId, newText: newText }).then(function (res) {
          if (!res || !res.success) {
            clearPendingTruncate();
            if (truncateTimer) { clearTimeout(truncateTimer); truncateTimer = null; }
            setStatus('就绪', 'ready');
            appendSystem('截断失败：' + ((res && res.error) || '未知错误'));
          }
        }).catch(function (err) {
          clearPendingTruncate();
          if (truncateTimer) { clearTimeout(truncateTimer); truncateTimer = null; }
          setStatus('就绪', 'ready');
          appendSystem('截断异常：' + ((err && err.message) || err));
        });
        return;
      }

      // 2. 纯净模式本地会话 / 首条提问 / 无 webMsgId：本地优雅物理截断并接续重新发送
      truncateUserMessage(msgEl, histItem);
      input.value = newText;
      send();
    }

    ta.addEventListener('input', function () { autoGrowTextarea(ta); });
    ta.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        // Ctrl+Enter：最后一条待发送 → 重新发送；历史消息 → 截断重发（原 doSaveOnly 已移除）
        if (isLatest) doSubmitLatest(); else doTruncate();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
      e.stopPropagation();
    });

    bar.querySelector('.msg-edit-cancel').addEventListener('click', function (e) {
      e.stopPropagation(); cancel();
    });

    if (isLatest) {
      if (!hasRepliedAfter) {
        // 最后一条待发送消息：绑定"重新发送"
        bar.querySelector('.msg-edit-save').addEventListener('click', function (e) {
          e.stopPropagation(); doSubmitLatest();
        });
      } else {
        // 最后一轮已完成：绑定"从此处截断重发"
        var btnLatestTrunc = bar.querySelector('.msg-edit-truncate');
        if (btnLatestTrunc) btnLatestTrunc.addEventListener('click', function (e) {
          e.stopPropagation(); doTruncate();
        });
      }
    } else {
      var btnQuote = bar.querySelector('.msg-edit-quote');
      if (btnQuote) btnQuote.addEventListener('click', function (e) {
        e.stopPropagation(); doQuote();
      });
      var btnTruncate = bar.querySelector('.msg-edit-truncate');
      if (btnTruncate) btnTruncate.addEventListener('click', function (e) {
        e.stopPropagation(); doTruncate();
      });
    }
  }

  function attachUserActions(msgEl, bubbleEl, getText, histItem) {
    if (msgEl.querySelector('.msg-actions')) return;
    var actions = document.createElement('div');
    actions.className = 'msg-actions user-actions';

    var editBtn = document.createElement('button');
    editBtn.className = 'msg-act-btn act-edit';
    editBtn.innerHTML = ACT_ICONS.edit;
    editBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var t = typeof getText === 'function' ? getText() : '';
      editUserMessage(msgEl, bubbleEl, t, histItem);
    });

    var copyBtn = document.createElement('button');
    copyBtn.className = 'msg-act-btn act-copy';
    copyBtn.innerHTML = ACT_ICONS.copy;
    copyBtn.setAttribute('data-tooltip', '复制');
    copyBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var t = typeof getText === 'function' ? getText() : '';
      copyTextToClipboard(t, copyBtn);
    });

    var delBtn = document.createElement('button');
    delBtn.className = 'msg-act-btn act-del';
    delBtn.innerHTML = ACT_ICONS.del;
    delBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var isLatest = isLatestUserMessage(msgEl);
      if (!isLatest) {
        var ok = confirm('确定要删除此条提问及对应的回答记录吗？');
        if (!ok) return;
      }
      deleteUserMessage(msgEl, histItem);
    });

    actions.appendChild(editBtn);
    actions.appendChild(copyBtn);
    actions.appendChild(delBtn);
    msgEl.insertBefore(actions, bubbleEl);
  }

  function deleteAssistantMessage(msgEl, histItem) {
    if (msgEl.parentNode) msgEl.parentNode.removeChild(msgEl);
    if (cur && cur.el === msgEl) {
      cur = null;
      resetStreamRender();
    }
    if (histItem) {
      var at = history.indexOf(histItem);
      if (at >= 0) { history.splice(at, 1); saveHist(); }
    } else {
      var text = plainBodyText(msgEl);
      for (var i = history.length - 1; i >= 0; i--) {
        if (history[i].t === 'assistant' && (history[i].text === text || (text && history[i].text && history[i].text.indexOf(text.slice(0, 30)) >= 0))) {
          history.splice(i, 1);
          saveHist();
          break;
        }
      }
    }
    // 删除后滚到底部：用户操作完应看到最新状态（最底部那一条）
    pinBottom = true;
    settleScrollBottom(true);
    var remaining = stream.querySelectorAll('.msg, .tool');
    if (!remaining.length) showEmptyState();
  }

  /** 取正文纯文本：剔除代码块头栏（语言标签 / 复制按钮），避免污染整条复制与删除匹配 */
  function plainBodyText(msgEl) {
    if (!msgEl) return '';
    var body = msgEl.querySelector ? msgEl.querySelector('.body') : null;
    if (!body) return msgEl.innerText || '';
    var clone = body.cloneNode(true);
    var heads = clone.querySelectorAll('.code-header');
    for (var i = 0; i < heads.length; i++) {
      if (heads[i].parentNode) heads[i].parentNode.removeChild(heads[i]);
    }
    // 脱离文档的节点取 innerText 会退化为 textContent（段落之间、块级元素之间的换行与空行
    // 全部丢失），所以必须临时挂进文档量取，量完立刻移除；离屏 + 隐藏，不触发可见闪烁。
    clone.style.position = 'absolute';
    clone.style.left = '-99999px';
    clone.style.top = '0';
    clone.style.width = (body.clientWidth || 600) + 'px';
    clone.style.visibility = 'hidden';
    clone.style.pointerEvents = 'none';
    var text = '';
    try {
      document.body.appendChild(clone);
      text = clone.innerText || '';
    } finally {
      if (clone.parentNode) clone.parentNode.removeChild(clone);
    }
    return text;
  }

  function attachAssistantActions(msgEl, getText, histItem) {
    if (msgEl.querySelector('.msg-actions')) return;
    var actions = document.createElement('div');
    actions.className = 'msg-actions assistant-actions';

    var copyBtn = document.createElement('button');
    copyBtn.className = 'msg-act-btn act-copy';
    copyBtn.innerHTML = ACT_ICONS.copy;
    copyBtn.setAttribute('data-tooltip', '复制');
    copyBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var t = typeof getText === 'function' ? getText() : '';
      copyTextToClipboard(t, copyBtn);
    });

    var delBtn = document.createElement('button');
    delBtn.className = 'msg-act-btn act-del';
    delBtn.innerHTML = ACT_ICONS.del;
    delBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      deleteAssistantMessage(msgEl, histItem);
    });

    actions.appendChild(copyBtn);
    actions.appendChild(delBtn);
    msgEl.appendChild(actions);
  }

  function attachCopy(container, getText) {
    if (container.classList.contains('assistant')) attachAssistantActions(container, getText);
    else if (container.classList.contains('user')) {
      var b = container.querySelector('.bubble');
      if (b) attachUserActions(container, b, getText);
    }
  }

  /** 渲染气泡内"技能/工具"标签（chip 样式；无删除按钮） */
  function renderBubbleChips(labels) {
    if (!labels || !labels.length) return '';
    return '<div class="bubble-chips">' + labels.map(function (l) {
      return '<span class="hint-chip"><span class="hc-label">' + esc(l) + '</span></span>';
    }).join('') + '</div>';
  }
  function addUser(text, histItem) {
    clearEmpty();
    var d = document.createElement('div');
    d.className = 'msg user';
    var bubble = document.createElement('div');
    bubble.className = 'bubble';
    var chips = (histItem && histItem.hints) ? histItem.hints : null;
    d.__ckChips = chips; // 供编辑取消时恢复
    bubble.innerHTML = esc(text) + renderBubbleChips(chips);
    d.appendChild(bubble);
    attachUserActions(d, bubble, function () { return text; }, histItem);
    stream.appendChild(d);
    scrollBottom(true);
    try { updateConvNav(); } catch (e) { /* ignore */ }
  }

  // 静态渲染助手消息（历史恢复专用，不走去重/流式逻辑，避免丢消息）
  function renderAssistantStatic(text, think, histItem) {
    clearEmpty();
    var d = document.createElement('div');
    d.className = 'msg assistant';
    var thinkHtml = '';
    if (think && think.trim()) {
      thinkHtml = '<div class="think"><div class="think-head"><svg class="caret" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg><span class="think-label">已思考 (' + countThinkChars(think) + ' 字)</span></div><div class="think-body">' + esc(think) + '</div></div>';
    }
    var hasText = !!(text && text.trim());
    var bodyHtml = '<div class="body"' + (hasText ? '' : ' style="display:none"') + '>' + (hasText ? renderMarkdown(text) : '') + '</div>';
    d.innerHTML = '<div class="prefix">' + PREFIX_SVG + 'Cuckoo</div>' + thinkHtml + bodyHtml;
    removeEmptyPres(d);
    var thinkEl = d.querySelector('.think');
    if (thinkEl) {
      var staticThinkBody = thinkEl.querySelector('.think-body');
      thinkEl.querySelector('.think-head').addEventListener('click', function () {
        var opening = !thinkEl.classList.contains('open');
        toggleDetail(thinkEl, 'open', 320);
        if (opening) scrollThinkToLatest({ thinkBody: staticThinkBody }, 320);
      });
    }
    attachAssistantActions(d, function () { return plainBodyText(d); }, histItem);
    stream.appendChild(d);
    return d;
  }

  function restoreHist() {
    if (!history.length) return;
    clearEmpty();
    var pendingTools = [];
    function flushTools() {
      for (var k = 0; k < pendingTools.length; k++) {
        try {
          var t = pendingTools[k];
          addToolStart(t.code, false); // 历史恢复：直接展开，不播入场动画
          if (t.success !== null && t.success !== undefined) {
            addToolEnd(t.success, t.output, t.error);
          } else {
            // 历史里 success===null = 上次页面崩溃/刷新时工具还没收尾。
            // 必须落终态，否则恢复出来的卡片永远显示"运行中"，
            // 且会让 isBusy() 判据与 DOM 表现脱节（曾致目标推进永久卡死）。
            addToolEnd(false, '', '上次会话中断，工具未执行完成');
          }
        } catch (err) { /* 单条工具恢复失败，跳过 */ }
      }
      pendingTools = [];
    }
    for (var i = 0; i < history.length; i++) {
      // 单条渲染失败不能中断整个恢复（否则其后"最近"的条目全丢）
      try {
        var e = history[i];
        if (e.t === 'tool') { pendingTools.push(e); continue; }
        flushTools();
        if (e.t === 'user') addUser(e.text, e);
        else if (e.t === 'assistant') renderAssistantStatic(e.text, e.think, e);
        else if (e.t === 'system') appendSystem(e.text);
        else if (e.t === 'plan') renderPlan(e.todos, false);
      } catch (err) {
        try { console.warn('[harness] 历史条目恢复失败:', err && err.message); } catch (_) {}
      }
    }
    try { flushTools(); } catch (err) { try { console.warn('[harness] 历史工具恢复失败:', err && err.message); } catch (_) {} }
    settleScrollBottom(true);
    try { updateConvNav(); } catch (e) { /* ignore */ }
    updateScrollBtn();
  }
  /**
   * 清掉"跨对话不该保留"的临时状态。
   *
   * 会话切换与"新对话"都要调 —— 任一处漏掉就会残留到下一个对话。
   * （曾漏掉附件/提示/工具计数：上一条没发出去的附件会跟着下一条消息发出去。）
   */
  function clearTransientState() {
    cancelGoalNudge();
    stopPlanTick();
    stopGoalTick();
    // 必须停表：本函数只改 generating / toolRunningCount，不碰 DOM class。
    // 若留着 sendTick，其自停条件（statusEl 含 busy）仍成立 → 状态栏永久显示「结果待发送」跨会话残留，
    // 且 onAiState / 1.5s 兜底都会因 !isBusy() 早退，兜不住。
    stopSendTick();
    toolRunningCount = 0;
    generating = false;
    // 暂停次数按当前对话会话计数：切会话/新对话清零，不把上一会话的次数带过来。
    sendPauseActive = false;
    pauseDurationMs = 0;
    pauseCount = 0;
    clearAbortSuppression();
    frameworkDriveUntil = 0;
    retryUntil = 0;
    // 同理必须显式清：本函数末尾直接改 DOM 绕过 setStatus，
    // 而 setStatus 才是清该状态位的唯一入口。残留会让下个会话里
    // 「就绪」状态被意外的 onStream 帧误判成「生成中…」并点亮停止键。
    inFrameworkPhase = false;
    // 作废在途的"立即发送"等待：切会话/新对话后，那条消息不应再被发出（否则会串到新会话）
    manualSendToken++;
    manualSendInFlight = false;
    flushingSuppressed = false;
    // 作废在途的提示词增强：切会话/新对话后回填就串台了，直接丢弃
    enhanceToken++;
    enhanceInFlight = false;
    setEnhanceBtnBusy(false);
    hideUndo(); // 清撤销条 + enhancePrevText + 停 timer，防跨会话从撤销入口串台
    lastDoneText = '';
    lastPushedAssistant = '';
    lastActivityAt = Date.now();
    // 待发送的附件与提示属于"上一条没发出去的消息"，绝不能带进新对话
    pendingFiles = [];
    renderAttach();
    pendingHints = [];
    renderHints();
    resetStreamRender(); // 复位流式增量渲染标记 + 清光标 DOM（切会话/新对话都要清）
    // 清掉未落盘的 saveHist 定时器：切会话会由 onSessionChanged 显式 saveHist；
    // 新对话会在后面 saveHist 空历史——都不该让残留 timer 再触发一次多余写盘
    if (_saveHistTimer) { clearTimeout(_saveHistTimer); _saveHistTimer = null; }
    cur = null;
    // 状态栏复位：本函数直接改了 generating / toolRunningCount，却不经过 setStatus，
    // 若不显式复位，切会话 / 新对话后状态栏会冻在「结果待发送（工具 Ns · 延迟 Ns）」
    // 或「工具运行中 Ns…」的旧文案上（计时虽停、文案还在），误导用户以为任务仍在跑。
    // 刻意直接改 DOM 而不走 setStatus：后者在"非 busy 且非 aborted"时会调度 maybeFlushQueue，
    // 而此刻 sendQueue 尚未被调用方清空（顺序在下面），会引入不必要的排队副作用。
    if (statusText) statusText.textContent = '就绪';
    if (statusEl) {
      statusEl.className = 'status ready';
      syncStatusVisibility();   // 同样按「宠物是否存在」裁决，不无脑隐藏
    }
    try { if (pet) pet.clearBubble(); } catch (e) { /* ignore */ }
    // 指示器必须同步刷新：上面已把 generating / toolRunningCount 清零，
    // 若只改文案不刷指示器，切会话后可能残留"停止按钮 + 进度条转动"，
    // 与"就绪"文案自相矛盾（resetConversation 原本就靠外部补，onSessionChanged 没有）。
    syncBusyIndicators();
  }

  /**
   * 完整重置当前对话（"新对话"）。
   *
   * 与"切换会话"的本质区别：切换是**按 session 存取**，新对话是**丢弃当前视图**。
   *
   * 关键在把 currentSessionId 归零：
   *  - 平台首页 URL 没有会话 id，紧接着到达的 session-changed 会带空 sid；
   *    若 currentSessionId 已是空，onSessionChanged 会在第一行早退 —— 这正是我们要的。
   *    否则它会把 localStorage 里的旧记录 loadHist() 回来，刚清干净的界面又被填满。
   *  - 旧会话的历史已随 pushHist 持久化在它自己的 key 下，切走不会丢。
   */
  function resetConversation(nextApiSessionId) {
    clearTransientState();

    // API 模式：新对话 = 切到主进程新建的空会话。旧会话的历史/计划/目标必须先
    // 按旧 session 作用域落盘，再切 apiSessionId；绝不能删除旧 session 的存档。
    if (apiTransportMode) {
      if (typeof nextApiSessionId === 'string' && nextApiSessionId && nextApiSessionId !== apiSessionId) {
        try { saveHist(); savePlanState(); saveGoalState(); } catch (e) { /* ignore */ }
        apiSessionId = nextApiSessionId;
      }
      try {
        localStorage.removeItem(histKey());
        localStorage.removeItem(planKeyOf(currentSessionId));
        localStorage.removeItem(goalKeyOf(currentSessionId));
      } catch (e) { /* ignore */ }
    }
    if (!apiTransportMode) currentSessionId = '';
    history = [];
    saveHist();
    stream.innerHTML = '';
    toolSeq = 0;
    cur = null;          // 流式气泡适配变量：随会话一起归零，否则残留到新对话
    sendQueue = [];
    renderSendQueue();

    // 计划：连存档一起清（空 sid 的存档就是上一次"新对话"留下的）
    planState = null;
    savePlanState();
    planBySession[scopedSessionKey()] = [];
    renderPlan([]);
    renderPlanBar();
    if (planPanel) planPanel.classList.remove('show');
    resetPlanDrive();

    // 目标
    goal = null;
    saveGoalState();
    goalNoProgress = 0;
    renderGoalBar();

    // 运行态与视图
    setStatus('就绪', 'ready');
    syncBusyIndicators();
    showEmptyState();
    pinBottom = true;
    updateScrollBtn();
    // 新对话的累计 usage 从 0 开始；否则顶部还挂着一轮的 token 数，看起来像没重置
    var apiUsageResetEl = document.getElementById('api-usage');
    if (apiUsageResetEl) {
      apiUsageResetEl.textContent = '';
      apiUsageResetEl.title = '';
      apiUsageResetEl.classList.remove('has-data');
    }
    try { input.focus(); } catch (e) { /* ignore */ }
  }

  // 会话切换：保存旧会话历史，加载新会话历史 + 切换该会话的 goal/plan
  function onSessionChanged(sid, providerId, profileId, nextApiSessionId, force) {
    if (typeof providerId === 'string' && providerId) applyApiTransportMode(providerId === 'api-key', profileId);
    sid = sid || '';
    var nextSession = (typeof nextApiSessionId === 'string') ? nextApiSessionId : apiSessionId;
    // 早退条件必须排除"首次到达空 sid"的场景：
    // 初始 currentSessionId=''，harness-ready 补发时若页面在首页（sid=''），
    // 原早退会直接 return，导致 localStorage 里已有的历史永远不被加载。
    // 加一个"是否已真正初始化过"的判断：currentSessionId 非空才算真的同会话。
    if (!force && sid === currentSessionId && (sid !== '' || currentSessionId !== '') && nextSession === apiSessionId) return;
    // 跨对话不该保留的临时状态（附件/提示/工具计数/中止窗口）一律先清，
    // 它们不属于任何会话，留着就是残留
    clearTransientState();
    // 存旧会话的 history + goal（按旧 session 作用域）
    try { localStorage.setItem(histKeyOf(currentSessionId), JSON.stringify(history)); } catch (e) { /* ignore */ }
    try { localStorage.setItem(goalKeyOf(currentSessionId), goal ? JSON.stringify(goal) : 'null'); } catch (e) { /* ignore */ }
    try { localStorage.setItem(planKeyOf(currentSessionId), planState ? JSON.stringify(planState) : 'null'); } catch (e) { /* ignore */ }
    currentSessionId = sid;
    if (apiTransportMode) apiSessionId = nextSession || apiSessionId;
    else apiSessionId = '';
    // 窗口组切换迁移：若目标窗口是「新分享会话」（本地无历史），用源窗口历史覆盖。
    // 必须在 currentSessionId 确定后应用——否则历史会存到空 key 被随后 loadHist 覆盖。
    var _impState = _pendingImportState;
    _pendingImportState = null;
    var _impQueue = null;
    var _impGoal = null, _impPlanState = null, _impPlanTodos = null, _impGoalNoProgress = -1;
    if (_impState && sid) {
      history = (_impState.history || []).slice();
      saveHist();  // 写入新 sid 的 key（覆盖可能的空历史）
      _impQueue = _impState.sendQueue || null;
      // 目标/计划迁移：会话隔离态，需在 loadGoalState/loadPlanState 之后覆盖（见下）
      _impGoal = _impState.goal || null;
      // phase 校验对齐 loadPlanState：缺 phase 视为无效，避免下游走到未定义分支
      _impPlanState = (_impState.planState && _impState.planState.phase) ? _impState.planState : null;
      _impPlanTodos = Array.isArray(_impState.planTodos) ? _impState.planTodos : null;
      // goalNoProgress 是独立变量（不在 goal 对象内），不显式带会丢"无进展计数"
      if (typeof _impState.goalNoProgress === 'number') _impGoalNoProgress = _impState.goalNoProgress;
    } else if (pendingTruncate && sid && sid === pendingTruncate.oldSid) {
      // 回到原会话 = 截断失败回退（分享页激活失败自动退回）：清掉待迁移状态，
      // 按原会话正常载入历史。若不拦住，截断后历史会覆盖原会话本地历史，造成视图与网页不一致。
      clearPendingTruncate();
      if (truncateTimer) { clearTimeout(truncateTimer); truncateTimer = null; }
      setStatus('就绪', 'ready');  // 兜底恢复状态：否则 UI 永久停在「截断中…」
      loadHist();
    } else if (pendingTruncate && sid) {
      // 到达新会话：用暂存的截断后历史覆盖（不读 localStorage，避免读到空 key）。
      history = pendingTruncate.history.slice();
      clearPendingTruncate();
      if (truncateTimer) { clearTimeout(truncateTimer); truncateTimer = null; }
      setStatus('就绪', 'ready');  // 截断已成功，必须复位状态；否则 UI 永久停在「截断中…」
      saveHist();  // 写入新 sid 的 key
    } else {
      // 无 pending，或 sid 为空（分享页 /share/xxx 中间态）→ 不动 pendingTruncate，等真正的新会话
      if (pendingTruncate) {
        // 截断流程仍在进行（正在分享页等待激活），显示明确进度而非"生成中…"
        setStatus('正在打开截断后的新会话…', 'busy');
      }
      loadHist();
    }
    loadGoalState();       // 载入新会话的 goal
    loadPlanState();       // 载入新会话的 plan 模式状态
    // 窗口组切换迁移：用源窗口的 goal/plan 覆盖。
    // loadGoalState/loadPlanState 读的是「新 sid」的 localStorage（空），
    // 故必须在它们之后、渲染之前覆盖，否则自动推进会断（目标窗口无 goal/plan）。
    if (_impGoal) {
      goal = _impGoal;
      if (typeof goal.elapsed !== 'number') goal.elapsed = 0;
      if (!goal.done && !goal.paused && !goal.startedAt) goal.startedAt = Date.now();
      saveGoalState();
    }
    if (_impGoalNoProgress >= 0) goalNoProgress = _impGoalNoProgress;
    if (_impPlanState) {
      planState = _impPlanState;
      if (typeof planState.elapsed !== 'number') planState.elapsed = 0;
      if (planState.phase === 'exec' && !planState.startedAt) planState.startedAt = Date.now();
      if (typeof planState.noProgress !== 'number') planState.noProgress = 0;
      if (typeof planState.round !== 'number') planState.round = 0;
      savePlanState();
    }
    if (_impPlanTodos) planBySession[scopedSessionKey()] = _impPlanTodos;
    renderGoalBar();
    renderPlan(planBySession[scopedSessionKey()] || []);  // 载入/迁移后的 plan 步骤
    renderPlanBar();
    cancelGoalNudge();
    cur = null;
    stream.innerHTML = '';
    sendQueue = [];
    renderSendQueue();
    // 迁移的待发队列：在清空后恢复（否则被上面的 sendQueue=[] 清掉）
    if (_impQueue && _impQueue.length) { sendQueue = _impQueue; renderSendQueue(); }
    if (!history.length) {
      showEmptyState();
      showCompactedHintIfAny();
      restoreApiHistoryFromRuntime();
      return;
    }
    restoreHist();
    scrollBottom(true);
    syncApiHistoryToRuntime();
    restoreApiHistoryFromRuntime();
  }

  // 恢复空态占位
  var EMPTY_HTML = null;
  function showEmptyState() {
    if (EMPTY_HTML == null) return;
    stream.innerHTML = EMPTY_HTML;
    empty = document.getElementById('empty');
    try { var cn = getConvNavEl(); if (cn) { cn.classList.remove('show'); cn.innerHTML = ''; } } catch (e) { /* ignore */ }
  }

  // ===== Goal（目标）/ Plan（计划）=====
  var GOAL_KEY = 'cuckoo-harness-goal-v1';
  // 目标自动推进：不限轮次，直到 AI 声明完成或用户手动停止
  var GOAL_NUDGE_DELAY = 3000;   // 纯文本回复后等待 ms；期间出现工具调用/新流式则取消催促
  var goal = null;               // { text, round, done }
  var goalNudgeTimer = null;
  var toolRunningCount = 0;
  // 计划按会话缓存（sessionId → todos）
  var planBySession = {};
  // ===== 计划模式状态（确认闸门：草拟 → 待确认 → 执行中，绝不自动开跑）=====
  var PLAN_KEY = 'cuckoo-harness-plan-v1';
  // { phase: 'draft' | 'confirm' | 'exec' | 'done', task, round, lastText, noProgress, startedAt, elapsed }
  //   draft   用户已下 /plan，等模型产出计划条目
  //   confirm 计划条目已就绪，等用户确认后才执行（闸门，不自动推进）
  //   exec    用户已确认，按计划执行（此时才有自动续跑）
  //   done    计划全部完成
  var planState = null;
  function planKeyOf(sid) { return PLAN_KEY + (sid ? ':' + sid : '') + apiScopeSuffix(sid); }
  function planKey() { return planKeyOf(currentSessionId); }
  function savePlanState() {
    try { localStorage.setItem(planKey(), planState ? JSON.stringify(planState) : 'null'); } catch (e) { /* ignore */ }
  }
  function loadPlanState() {
    try {
      var raw = localStorage.getItem(planKey());
      if (raw == null && apiTransportMode && currentSessionId === 'api') {
        var oldProfile = apiProfileId ? localStorage.getItem(PLAN_KEY + ':api:' + apiProfileId) : null;
        if (oldProfile == null) oldProfile = localStorage.getItem(PLAN_KEY + ':api');
        raw = oldProfile;
        if (raw != null) { try { localStorage.setItem(planKey(), raw); } catch (e) { /* ignore */ } }
      }
      planState = JSON.parse(raw || 'null');
    } catch (e) { planState = null; }
    if (planState && !planState.phase) planState = null;
    if (planState) {
      if (typeof planState.elapsed !== 'number') planState.elapsed = 0;
      if (planState.phase === 'exec' && !planState.startedAt) planState.startedAt = Date.now();
      if (typeof planState.noProgress !== 'number') planState.noProgress = 0;
      if (typeof planState.round !== 'number') planState.round = 0;
    }
  }
  function planTodos() { return planBySession[scopedSessionKey()] || []; }
  /** 计划是否有未完成步骤（pending / in_progress） */
  function planHasPending() {
    var todos = planTodos();
    for (var i = 0; i < todos.length; i++) {
      var st = String(todos[i].status || 'pending').toLowerCase();
      if (st === 'completed' || st === 'done' || st === 'complete' || st === 'finished') continue;
      return true;
    }
    return false;
  }
  /** 计划模式是否在驱动：显式开启 + 未暂停（不再依赖"AI 恰好写过 todo"这种隐式条件） */
  /** 计划模式是否处于草拟/待确认（此时 harness 不主动推进，等模型出计划或用户确认） */
  /** 计划模式是否处于草拟/待确认/等待输入（此时 harness 不主动推进） */
  function planIsWaiting() {
    return !!(planState && (planState.phase === 'draft' || planState.phase === 'confirm'));
  }
  function planElapsedMs() {
    if (!planState) return 0;
    return (planState.elapsed || 0) + (planState.startedAt ? (Date.now() - planState.startedAt) : 0);
  }

  var goalbar = document.getElementById('goalbar');
  var goalTextEl = document.getElementById('goal-text');
  var goalStateTextEl = document.getElementById('goal-state-text');
  var goalRoundEl = document.getElementById('goal-round');

  function goalKeyOf(sid) { return GOAL_KEY + (sid ? ':' + sid : '') + apiScopeSuffix(sid); }
  function goalKey() { return goalKeyOf(currentSessionId); }
  function saveGoalState() {
    try { localStorage.setItem(goalKey(), goal ? JSON.stringify(goal) : 'null'); } catch (e) { /* ignore */ }
  }
  function loadGoalState() {
    try {
      var raw = localStorage.getItem(goalKey());
      if (raw == null && apiTransportMode && currentSessionId === 'api') {
        var oldGoalProfile = apiProfileId ? localStorage.getItem(GOAL_KEY + ':api:' + apiProfileId) : null;
        if (oldGoalProfile == null) oldGoalProfile = localStorage.getItem(GOAL_KEY + ':api');
        raw = oldGoalProfile;
        if (raw != null) { try { localStorage.setItem(goalKey(), raw); } catch (e) { /* ignore */ } }
      }
      goal = JSON.parse(raw || 'null');
    } catch (e) { goal = null; }
    if (goal && (!goal.text)) goal = null;
    // 兼容旧存档（无计时字段）：运行中的目标续上进度表
    if (goal) {
      if (typeof goal.elapsed !== 'number') goal.elapsed = 0;
      if (!goal.done && !goal.paused && !goal.startedAt) goal.startedAt = Date.now();
    }
  }

  // 目标条内的"目标描述"就是编辑框：去掉可能残留的 [目标]/[计划] 展示标签
  function stripGoalLabel(s) {
    return String(s == null ? '' : s).replace(/^\[(?:目标|计划)\]\s*/, '');
  }

  /** 计时：paused/done 时冻结在 goal.elapsed，running 时叠加 startedAt 至今 */
  function goalElapsedMs() {
    if (!goal) return 0;
    return (goal.elapsed || 0) + (goal.startedAt ? (Date.now() - goal.startedAt) : 0);
  }
  function fmtElapsed(ms) {
    var s = Math.max(0, Math.floor((ms || 0) / 1000));
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return h > 0 ? (h + ':' + p(m) + ':' + p(ss)) : (m + ':' + p(ss));
  }
  var goalTickTimer = null;
  function startGoalTick() {
    if (goalTickTimer) return;
    goalTickTimer = setInterval(renderGoalMeta, 1000);
  }
  function stopGoalTick() {
    if (goalTickTimer) { clearInterval(goalTickTimer); goalTickTimer = null; }
  }
  /** 只刷新状态灯 / 轮数 / 计时（不动编辑框，避免抢用户光标） */
  function renderGoalMeta() {
    if (!goal) return;
    goalStateTextEl.textContent = goal.done ? '已完成' : (goal.paused ? '已暂停' : '进行中');
    // Math.max(1, ...) 兜底：兼容历史遗留 round=0 的已完成目标，避免显示"迭代 0 / 50"
    var shownRound = Math.max(1, goal.round || 0);
    goalRoundEl.textContent = '迭代 ' + shownRound + (goal.maxIterations ? ' / ' + goal.maxIterations : '') + ' · ' + fmtElapsed(goalElapsedMs());
  }

  function renderGoalBar() {
    if (!goalbar) return;
    if (!goal) { goalbar.classList.remove('show'); stopGoalTick(); return; }
    goalbar.className = 'goalbar show ' + (goal.done ? 'done' : (goal.paused ? 'paused' : 'running'));
    if (goalTextEl) {
      // 用户正在编辑时不覆盖输入内容
      if (document.activeElement !== goalTextEl) { goalTextEl.value = stripGoalLabel(goal.text) || goal.text; autoGrowTextarea(goalTextEl); }
      goalTextEl.readOnly = !!goal.done;
      goalTextEl.title = goal.text;
    }
    renderGoalMeta();
    var tg = document.getElementById('goal-toggle');
    if (tg) { tg.textContent = goal.done ? '完成' : (goal.paused ? '继续' : '暂停'); tg.style.display = goal.done ? 'none' : ''; }
    var cc = document.getElementById('goal-cancel');
    if (cc) cc.textContent = goal.done ? '清除' : '退出';
    if (goal.done || goal.paused) stopGoalTick(); else startGoalTick();
  }

  /** 读最大迭代次数（设置项，默认 50） */
  function goalMaxIterations() {
    try {
      var v = parseInt(localStorage.getItem('cuckoo-goal-max-iterations') || '', 10);
      if (Number.isFinite(v) && v > 0) return v;
    } catch (e) { /* ignore */ }
    return 50;
  }

  // 构造目标推进指令（发给 AI 的完整文本）
  function buildGoalSendText(gt) {
    return '【目标】' + gt + '\n\n请持续推进并完成上述目标，要求：\n' +
      '1. 优先使用可用工具实际推进（读写文件、执行命令、检索等），而非只输出计划；\n' +
      '2. 一轮无法完成时直接继续下一轮，无需等待用户确认；\n' +
      '3. 目标的所有要求确实完成后，调用 goalDone() 工具结束目标（写成 ' + FENCE + 'cuckoo 代码块，界面上不会显示这行调用）；\n' +
      '4. 遇到无法解决的阻碍时，说明原因并暂停等待。';
  }

  function startGoal(text) {
    cancelGoalNudge();
    // round 语义 = "当前正在进行第 N 轮"（从 1 起），而不是"已自动续跑过几次"。
    // 起始设 1，是因为 /goal 本身即触发第 1 轮 AI 工作；nudge 时递增表示进入下一轮。
    goal = { text: text, round: 1, done: false, paused: false, maxIterations: goalMaxIterations(), lastText: '', startedAt: Date.now(), elapsed: 0 };
    goalNoProgress = 0;
    saveGoalState();
    renderGoalBar();
    appendSystem('目标已设定（自动迭代，最多 ' + goal.maxIterations + ' 轮；完成后 AI 会自行收尾）');
    pushHist({ t: 'system', text: '目标已设定：' + text });
  }

  function stopGoal(reason) {
    cancelGoalNudge();
    stopGoalTick();
    if (reason) {
      appendSystem(reason);
      pushHist({ t: 'system', text: reason });
    }
    goal = null;
    saveGoalState();
    renderGoalBar();
  }

  /**
   * 退出目标 = 立刻停手：中止当前生成/工具循环 + 清掉待发的自动续跑。
   * 与"暂停"同样的语义（用户要的是立即中止），只是额外清除目标本身。
   */
  function exitGoal() {
    var reason = '已退出目标，当前任务已中止';
    cancelGoalNudge();
    markAborted();
    clearPendingBubble();
    setStatus('就绪', 'ready');
    stopGoal(reason);
    if (api.stop) { try { api.stop().catch(function () { /* ignore */ }); } catch (e) { /* ignore */ } }
  }

  /** 清理 Markdown 渲染出来的空代码块（如剥离工具块后残留的空 pre） */
  function removeEmptyPres(container) {
    if (!container) return;
    var pres = container.querySelectorAll('pre');
    for (var i = 0; i < pres.length; i++) {
      if (!pres[i].textContent.trim() && pres[i].parentNode) {
        pres[i].parentNode.removeChild(pres[i]);
      }
    }
  }

  /**
   * 收尾当前助手气泡：纯占位（仅三点、无思考无正文）→ 整块移除；有内容 → 只摘三点与流式光标。
   *
   * 判据基于 DOM 真实内容，**不可**依赖 cur.pending 标志：该标志在首个流式事件（哪怕仅思考）
   * 到达时即被置 false，而 body 里的三点要到出现正文才被覆盖 —— 用标志判断会在
   * "仅思考 / 仅工具"回合漏清，三点永久残留在历史里（曾致历史消息恒显"生成中"三点）。
   */
  function clearPendingBubble() {
    if (!cur) { resetStreamRender(); return; }
    var dots = cur.body ? cur.body.querySelector('.pending-dots') : null;
    var hasThink = false, hasText = false;
    try { hasThink = !!(cur.thinkBody && cur.thinkBody.textContent && cur.thinkBody.textContent.trim()); } catch (e) { /* ignore */ }
    try { hasText = !!(cur.body && cur.body.textContent && cur.body.textContent.trim()); } catch (e) { /* ignore */ }
    // 无思考、无正文 → 空占位，整块移除（不论有无三点 dots；
    // 经 onStream 创建的占位气泡本就不含 dots，旧条件会漏删而残留空白气泡）
    if (!hasThink && !hasText) {
      if (cur.el && cur.el.parentNode) cur.el.parentNode.removeChild(cur.el); // 纯占位：整块移除
    } else {
      if (dots && dots.parentNode) dots.parentNode.removeChild(dots);
      // 有思考但无正文：隐藏空的 body 容器，防止出现多余的空白块
      if (cur.body && !cur.body.textContent.trim()) {
        cur.body.innerHTML = '';
        cur.body.style.display = 'none';
      }
    }
    // 光标清理由 resetStreamRender 统一负责（从实际父节点摘除，含 thinkBody）
    cur = null;
    resetStreamRender();
  }

  function cancelGoalNudge() {
    if (goalNudgeTimer) { clearTimeout(goalNudgeTimer); goalNudgeTimer = null; }
  }

  /** goal 无进展检测：连续多轮输出相同 → 停（防死循环烧 token） */
  var goalNoProgress = 0;
  function checkProgress(text) {
    if (!goal) return;
    var t = String(text || '').trim();
    if (t && t === goal.lastText) goalNoProgress++;
    else goalNoProgress = 0;
    goal.lastText = t;
  }

  /** 计划无进展检测：连续多轮输出相同 → 退回待确认 */
  function checkPlanProgress(text) {
    if (!planState) return;
    var t = String(text || '').trim();
    if (t && t === planState.lastText) planState.noProgress = (planState.noProgress || 0) + 1;
    else planState.noProgress = 0;
    planState.lastText = t;
    savePlanState();
  }
  /** 新一轮计划驱动开始时清零统计（仅执行阶段重置，不影响闸门阶段） */
  function resetPlanDrive() {
    if (!planState || planState.phase !== 'exec') return;
    planState.lastText = '';
    planState.noProgress = 0;
    savePlanState();
  }

  /**
   * 纯文本回合结束 → 延迟自动续跑。
   * 只服务 goal（以及用户已确认执行后的 plan）。
   * ★ plan 在 confirm 阶段绝不自动推进 —— 那是等待用户确认的闸门。
   */
  // 续跑重试退避：nudge 到点时若仍忙（工具在跑 / 流式未停），不能直接丢弃 ——
  // 正常靠后续 assistant-done / tool-end 重新调度，但那些事件一旦丢失（页面异常、
  // 计数泄漏）目标就永久卡死。这里自带退避重试，确保目标推进不会因单次错过而停摆。
  var goalNudgeRetries = 0;
  var GOAL_NUDGE_RETRY_MAX = 12;
  function scheduleGoalNudgeRetry() {
    var gOn = !!(goal && !goal.done && !goal.paused);
    var pOn = !gOn && planIsExecuting();
    if (!gOn && !pOn) return;
    if (goalNudgeRetries >= GOAL_NUDGE_RETRY_MAX) {
      // 重试用尽：仍忙则放弃本次（真·长任务由 tool-end 再触发；异常情况由静默兜底收尾）
      goalNudgeRetries = 0;
      return;
    }
    goalNudgeRetries++;
    var delay = Math.min(GOAL_NUDGE_DELAY * Math.pow(2, goalNudgeRetries - 1), 30000);
    if (goalNudgeTimer) clearTimeout(goalNudgeTimer);
    goalNudgeTimer = setTimeout(function () {
      goalNudgeTimer = null;
      if (isBusy()) { scheduleGoalNudgeRetry(); return; }
      goalNudgeRetries = 0;
      scheduleGoalNudge();
    }, delay);
  }

  function scheduleGoalNudge() {
    var goalActive = !!(goal && !goal.done && !goal.paused);
    var planActive = !goalActive && planIsExecuting();
    if (!goalActive && !planActive) return;
    cancelGoalNudge();
    goalNudgeTimer = setTimeout(function () {
      goalNudgeTimer = null;
      if (isBusy()) { scheduleGoalNudgeRetry(); return; }
      var gOn = !!(goal && !goal.done && !goal.paused);
      var pOn = !gOn && planIsExecuting();
      if (!gOn && !pOn) return;
      clearAbortSuppression();
      if (gOn) {
        // ---- goal 驱动 ----
        if (goal.maxIterations && goal.round >= goal.maxIterations) {
          goal.done = true; saveGoalState(); renderGoalBar();
          appendSystem('目标已达最大迭代次数（' + goal.maxIterations + ' 轮），停止');
          pushHist({ t: 'system', text: '目标达最大迭代次数，停止' });
          return;
        }
        if (goalNoProgress >= 3) {
          goal.done = true; saveGoalState(); renderGoalBar();
          appendSystem('目标连续多轮无进展，停止');
          pushHist({ t: 'system', text: '目标无进展，停止' });
          return;
        }
        // round 表示"当前第几轮"：这里递增 = 进入下一轮（新发出一条 nudge 消息）
        goal.round++;
        saveGoalState();
        renderGoalBar();
      } else {
        // ---- plan 执行驱动（仅用户确认后）----
        if (!planHasPending()) { finishPlan(); return; }
        if ((planState.noProgress || 0) >= 3) {
          planState.phase = 'confirm'; // 卡住了 → 退回闸门，交回用户决定
          planState.elapsed = planElapsedMs();
          planState.startedAt = 0;
          savePlanState(); renderPlanBar();
          appendSystem('计划连续多轮无进展，已回到待确认状态');
          pushHist({ t: 'system', text: '计划无进展，已回到待确认状态' });
          return;
        }
        planState.round++;
        savePlanState();
        renderPlanBar();
      }
      goalNudgeRetries = 0;
      setStatus('模型思考中…', 'busy'); // 发出推进指令，等模型响应：思考中（出字后由 onStream 切输出中）
      if (!cur) cur = createAssistant();
      if (api.sendMessage) api.sendMessage(nudgeSendText(gOn));
    }, GOAL_NUDGE_DELAY);
  }

  /** 计划是否处于"已确认、正在执行"状态（只有这个阶段才自动续跑） */
  function planIsExecuting() {
    return !!(planState && planState.phase === 'exec');
  }

  /** 计划全部完成 → 收尾 */
  function finishPlan() {
    if (!planState) return;
    planState.phase = 'done';
    planState.elapsed = planElapsedMs();
    planState.startedAt = 0;
    savePlanState();
    renderPlanBar();
    appendSystem('计划已全部完成');
    pushHist({ t: 'system', text: '计划已全部完成' });
  }

  /** 自动续跑时发给 AI 的文本（goal / plan 执行两种语义） */
  function nudgeSendText(goalMode) {
    if (goalMode) return '继续推进当前目标。若目标已全部完成，请调用 goalDone() 工具结束目标。';
    return '继续执行计划中尚未完成的步骤，并立即用 todoWrite 更新状态：完成的标记为 completed、正在做的标记为 in_progress。' +
      '全部完成后把所有步骤标记为 completed。' +
      '（todoWrite 必须写成 ' + FENCE + 'cuckoo 代码块调用，不要输出 JSON 正文。）';
  }

  /**
   * 模型是否在向用户索要信息（合理阻塞）。
   * 此时绝不能自动催"继续" —— 那是把模型的正确判断当故障，会把回复刷成一堆重复索要。
   */
  function asksForUserInput(text) {
    var t = String(text || '');
    if (!t) return false;
    // 典型句式：需要你补充 / 请提供 / 需要确认 / 缺少你的输入 / 等你回复 …
    var pat = /(需要(你|您)?(补充|提供|确认|输入|告知|说明)|请(补充|提供|告知|说明|确认)|缺少(你|您的)?输入|缺少(必要)?信息|无法(继续|凭空|推进)|\bwaiting for (your|user) input\b|需要更多(信息|细节))/;
    return pat.test(t);
  }

  /**
   * 计划执行阶段进入"等待用户输入"：暂停自动续跑并把状态显示出来。
   * 这不是失败，是计划需要外部输入才能继续。
   */
  function planBlockedOnUser() {
    if (!planState || planState.phase !== 'exec') return;
    planState.phase = 'blocked';
    planState.elapsed = planElapsedMs();
    planState.startedAt = 0;
    savePlanState();
    renderPlanBar();
    appendSystem('计划需要你补充信息才能继续 —— 自动推进已停止');
    pushHist({ t: 'system', text: '计划等待用户输入，自动推进已停止' });
  }

  /**
   * 计划模式首轮指令：只要求"列出计划条目"，明确禁止执行。
   * ★ 必须显式给出 cuckoo 代码块写法 —— 工具调用是沙箱里的 JS 全局函数
   *   (globalThis.todoWrite)，裸 JSON 正文不会被执行，harness 也读不到条目。
   *   另外：代码块外的正文要正常写说明文字，不要整段输出 JSON。
   */
  function buildPlanSendText(task) {
    var head = task ? ('【计划任务】' + task + '\n\n') : '';
    return head + '本次先只做「计划」，不要执行任何任务：\n' +
      '1. 用 todoWrite 工具列出完成该任务所需的完整分步计划，每一步一条，status 全部为 pending；\n' +
      '2. 计划要从头到尾覆盖整个任务，粒度适中（不要合并成一步，也不要把一步拆碎）；\n' +
      '3. 调用 todoWrite 属于"制定计划"本身，不算执行任务；除 todoWrite 外不要调用任何其它工具；\n' +
      '4. todoWrite 调用后立即停下，**用一两句自然语言**说明计划已列出并等待用户确认。\n\n' +
      '注意：工具调用必须写成 ' + FENCE + 'cuckoo 代码块（这是本环境的唯一调用方式），' +
      '不要把计划以 JSON 正文或 ' + FENCE + 'json 代码块的形式直接输出。写法示例：\n\n' +
      FENCE + 'cuckoo\n' +
      'const r = await todoWrite([\n' +
      '  { content: "第一步说明", status: "pending" },\n' +
      '  { content: "第二步说明", status: "pending" }\n' +
      ']);\n' +
      'log(r);\n' +
      FENCE + '\n';
  }

  function onGoalDone() {
    cancelGoalNudge();
    if (goal && !goal.done) {
      goal.done = true;
      goal.elapsed = goalElapsedMs();
      goal.startedAt = 0;
      saveGoalState();
      renderGoalBar();
      appendSystem('目标已完成（AI 已调用 goalDone 结束目标）');
      pushHist({ t: 'system', text: '目标已完成' });
    }
  }

  /** 就地改目标：沿用已跑轮数/已用时间，不重置进度，也不额外催一轮 */
  function setGoalText(text) {
    var t = String(text == null ? '' : text).trim();
    if (!goal || goal.done) return;
    if (!t || t === goal.text) { renderGoalBar(); return; }
    goal.text = t;
    goal.lastText = '';
    goalNoProgress = 0;
    saveGoalState();
    renderGoalBar();
    appendSystem('目标已修改：' + t);
    pushHist({ t: 'system', text: '目标已修改：' + t });
  }

  // 目标文本就地编辑（多行：Enter 换行 / Ctrl+Enter 提交 / Esc 撤销 / 失焦提交）
  var goalInput = document.getElementById('goal-text');
  if (goalInput) {
    goalInput.addEventListener('input', function () { autoGrowTextarea(goalInput); });
    goalInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); setGoalText(goalInput.value); goalInput.blur(); }
      else if (e.key === 'Escape') { e.preventDefault(); if (goal) goalInput.value = stripGoalLabel(goal.text) || goal.text; autoGrowTextarea(goalInput); goalInput.blur(); }
      e.stopPropagation();
    });
    goalInput.addEventListener('blur', function () { setGoalText(goalInput.value); });
  }

  // 暂停/继续：暂停 = 立即中止当前任务（与 DSH 一致），继续 = 立刻接着推进
  var goalToggleBtn = document.getElementById('goal-toggle');
  if (goalToggleBtn) goalToggleBtn.addEventListener('click', function () {
    if (!goal || goal.done) return;
    goal.paused = !goal.paused;
    if (goal.paused) {
      // 记录已用时间并停表
      goal.elapsed = goalElapsedMs();
      goal.startedAt = 0;
      cancelGoalNudge();
      markAborted();
      setStatus('就绪', 'ready');
      appendSystem('目标已暂停，当前任务已中止');
      pushHist({ t: 'system', text: '目标已暂停，当前任务已中止' });
      if (api.stop) { try { api.stop().catch(function () { /* ignore */ }); } catch (e) { /* ignore */ } }
    } else {
      goal.startedAt = Date.now();
      appendSystem('目标已继续');
      pushHist({ t: 'system', text: '目标已继续' });
      scheduleGoalNudge();
    }
    saveGoalState(); renderGoalBar();
  });
  // 退出/清除
  var goalCancelBtn = document.getElementById('goal-cancel');
  if (goalCancelBtn) goalCancelBtn.addEventListener('click', function () {
    if (goal && goal.done) stopGoal('');
    else exitGoal();
  });

  // ----- Plan（计划，数据来自官方 todoWrite 工具） -----
  var planPanel = document.getElementById('plan-panel');
  var planBodyEl = document.getElementById('plan-body');
  var planCountEl = document.getElementById('plan-count');
  var planBarFillEl = document.getElementById('plan-bar-fill');

  var PLAN_ICON = {
    pending: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="5.5"/></svg>',
    in_progress: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2.4" fill="currentColor" stroke="none"/></svg>',
    completed: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.3"/><path d="M5.3 8.3l1.8 1.8 3.6-4"/></svg>'
  };

  function renderPlan(todos, expand) {
    if (!planPanel) return;
    todos = todos || [];
    // 计划模式开着时，即使还没有 todo 也要显示面板 —— 否则用户看不到模式状态
    if (!todos.length && !planState) { planPanel.classList.remove('show'); return; }
    var wasShown = planPanel.classList.contains('show');
    planPanel.classList.add('show');
    var done = 0, html = '';
    for (var i = 0; i < todos.length; i++) {
      var st = String(todos[i].status || 'pending').toLowerCase();
      if (st === 'done' || st === 'complete' || st === 'finished') st = 'completed';
      if (st === 'doing' || st === 'active' || st === 'inprogress') st = 'in_progress';
      if (st === 'completed') done++;
      var cls = st === 'in_progress' ? 'in_progress' : (st === 'completed' ? 'completed' : '');
      // 编号 1 2 3 …（待确认阶段用序号前缀，让用户逐条核对）
      html += '<div class="plan-item ' + cls + '">' +
        '<span class="pi-num">' + (i + 1) + '.</span>' +
        '<span class="pi-state st-' + st + '">' + (PLAN_ICON[st] || PLAN_ICON.pending) + '</span>' +
        '<span class="pi-text">' + esc(todos[i].content || '') + '</span></div>';
    }
    if (!todos.length) {
      html = '<div class="plan-empty">' +
        (planState && planState.phase === 'draft' ? '正在生成计划条目…' : '（暂无计划条目）') +
        '</div>';
    }
    planBodyEl.innerHTML = html;
    planCountEl.textContent = todos.length ? (done + '/' + todos.length) : '0/0';
    planBarFillEl.style.width = todos.length ? (Math.round(done / todos.length * 100) + '%') : '0%';
    // 首次出现自动展开；之后保留用户的手动开合状态
    if (expand !== false && (!wasShown || planPanel.classList.contains('open'))) planPanel.classList.add('open');
    renderPlanBar();
  }

  /** 计划条状态渲染：按 phase 三态闸门显示（草拟 / 待确认 / 执行中 / 已完成） */
  function renderPlanBar() {
    if (!planPanel) return;
    var stEl = document.getElementById('plan-state');
    var actEl = document.querySelector('.plan-head .p-actions');
    var rEl = document.getElementById('plan-round');
    var tg = document.getElementById('plan-toggle');
    var cf = document.getElementById('plan-confirm');
    var ex = document.getElementById('plan-exit');
    if (!planState) {
      planPanel.classList.remove('running', 'done', 'paused');
      if (stEl) stEl.style.display = 'none';
      if (rEl) rEl.textContent = '';
      if (actEl) actEl.style.display = 'none';
      stopPlanTick();
      return;
    }
    if (stEl) stEl.style.display = '';
    if (actEl) actEl.style.display = '';
    var phase = planState.phase;
    var allDone = phase === 'done' || (planTodos().length > 0 && !planHasPending() && phase !== 'confirm' && phase !== 'draft');
    planPanel.classList.toggle('running', phase === 'exec');
    planPanel.classList.toggle('done', allDone);
    planPanel.classList.toggle('paused', phase === 'confirm' || phase === 'draft' || phase === 'blocked');
    var label = { draft: '生成计划中', confirm: '待确认', exec: '执行中', blocked: '等待你的输入', done: '已完成' }[phase] || '计划';
    var stText = document.getElementById('plan-state-text');
    if (stText) stText.textContent = allDone ? '已完成' : label;
    if (rEl) {
      rEl.textContent = planState.round
        ? ('迭代 ' + planState.round + (planState.startedAt || planState.elapsed ? ' · ' + fmtElapsed(planElapsedMs()) : ''))
        : '';
    }
    // 按钮随阶段切换：确认/阻塞给主按钮；执行中给"暂停"
    if (cf) {
      cf.style.display = (phase === 'confirm' || phase === 'blocked') ? '' : 'none';
      cf.textContent = (phase === 'blocked') ? '继续' : '执行';
    }
    if (tg) tg.style.display = (phase === 'exec') ? '' : 'none';
    if (ex) ex.textContent = (phase === 'done') ? '清除' : '退出';
    if (phase === 'exec') startPlanTick(); else stopPlanTick();
  }

  var planTickTimer = null;
  function startPlanTick() {
    if (planTickTimer) return;
    planTickTimer = setInterval(function () { if (planIsExecuting()) renderPlanBar(); }, 1000);
  }
  function stopPlanTick() {
    if (planTickTimer) { clearInterval(planTickTimer); planTickTimer = null; }
  }

  /**
   * 开启计划模式 → 进入【草拟】阶段：只要模型产出计划条目，不执行任何任务。
   * 计划就绪后进入【待确认】，等用户点"执行"才推进（闸门）。
   */
  function startPlanMode(task) {
    cancelGoalNudge();
    planBySession[scopedSessionKey()] = [];   // 新计划：清掉上一轮条目
    planState = {
      phase: 'draft', task: task || '', round: 0,
      lastText: '', noProgress: 0, startedAt: 0, elapsed: 0
    };
    savePlanState();
    renderPlan([], true);
    renderPlanBar();
    appendSystem('计划模式：先列出完整计划条目，确认后再执行');
    pushHist({ t: 'system', text: '计划模式：先列出计划条目，等待确认' });
  }

  /** 计划条目已就绪 → 进入【待确认】闸门（不自动执行） */
  function planAwaitConfirm() {
    if (!planState || planState.phase !== 'draft') return;
    planState.phase = 'confirm';
    savePlanState();
    renderPlanBar();
    appendSystem('计划已就绪，共 ' + planTodos().length + ' 步 —— 确认后开始执行');
    pushHist({ t: 'system', text: '计划已就绪，等待确认' });
  }

  /** 从 start 处的 open 字符扫描到配对的 close（跳过字符串字面量） */
  function scanBalanced(s, start, open, close) {
    var depth = 0, inStr = false, esc = false;
    for (var i = start; i < s.length; i++) {
      var c = s.charAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === open) depth++;
      else if (c === close) { depth--; if (depth === 0) return i; }
    }
    return -1;
  }

  /**
   * 模型偶尔会把计划写成裸 JSON 正文（而不是走 cuckoo 代码块协议）。
   * 这里仅做「结构化识别」：把这类 JSON 认成计划条目，让面板仍然可用。
   * 不修改、不屏蔽正文 —— 正文显示交给 bridge 的 stripToolBlocks（只剥 cuckoo 块）。
   */
  function tryParseTodoJson(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s || s.indexOf('todos') < 0) return null;
    var parsed = null;
    // 允许 ```json 围栏包裹
    var fenceIdx = s.indexOf(FENCE);
    if (fenceIdx >= 0) {
      var endFence = s.indexOf(FENCE, fenceIdx + FENCE.length);
      var body = endFence > 0 ? s.slice(fenceIdx + FENCE.length, endFence) : s.slice(fenceIdx + FENCE.length);
      body = body.replace(/^[ \t]*(?:json|JSON)?[ \t]*\r?\n/, '').trim();
      try { parsed = JSON.parse(body); } catch (e) { parsed = null; }
    }
    if (!parsed) {
      // 裸 JSON：从 "todos" 回退到外围 { 或 [
      var idx = s.indexOf('"todos"');
      if (idx < 0) idx = s.indexOf('todos');
      if (idx < 0) return null;
      var brace = s.lastIndexOf('{', idx);
      if (brace >= 0) {
        var endB = scanBalanced(s, brace, '{', '}');
        if (endB > 0) { try { parsed = JSON.parse(s.slice(brace, endB + 1)); } catch (e) { parsed = null; } }
      }
      if (!parsed) {
        var bracket = s.indexOf('[', idx);
        if (bracket >= 0) {
          var endA = scanBalanced(s, bracket, '[', ']');
          if (endA > 0) { try { parsed = JSON.parse(s.slice(bracket, endA + 1)); } catch (e) { parsed = null; } }
        }
      }
    }
    if (!parsed) return null;
    var arr = Array.isArray(parsed) ? parsed
      : (Array.isArray(parsed.todos) ? parsed.todos
        : (Array.isArray(parsed.todo) ? parsed.todo
          : (Array.isArray(parsed.plan) ? parsed.plan : null)));
    if (!arr || !arr.length) return null;
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var it = arr[i];
      if (it == null) continue;
      var content = (typeof it === 'string')
        ? String(it).trim()
        : String(it.content || it.text || it.title || it.task || it.step || '').trim();
      if (!content) continue;
      var st = (typeof it === 'object' && it.status) ? String(it.status).toLowerCase() : 'pending';
      out.push({ content: content, status: st });
    }
    return out.length ? out : null;
  }

  /** 用户确认 → 进入【执行】阶段；从 blocked 恢复则继续原计划 */
  function confirmPlan() {
    if (!planState) return;
    var fromBlocked = planState.phase === 'blocked';
    if (planState.phase !== 'confirm' && !fromBlocked) return;
    planState.phase = 'exec';
    planState.lastText = '';
    planState.noProgress = 0;
    if (!fromBlocked) planState.round = 0;
    planState.startedAt = Date.now();
    if (!fromBlocked) planState.elapsed = 0;
    savePlanState();
    renderPlanBar();
    appendSystem(fromBlocked ? '已继续执行计划' : '已确认，开始按计划执行');
    pushHist({ t: 'system', text: fromBlocked ? '已继续执行计划' : '已确认计划，开始执行' });
    // 立即发一条推进指令，进入执行循环
    clearAbortSuppression();
    setStatus('模型思考中…', 'busy');
    if (!cur) cur = createAssistant();
    if (api.sendMessage) api.sendMessage(nudgeSendText(false));
  }

  /** 退出计划模式：立即中止当前任务并清除计划状态与条目 */
  function exitPlanMode(reason) {
    cancelGoalNudge();
    markAborted();
    clearPendingBubble();
    setStatus('就绪', 'ready');
    planState = null;
    planBySession[scopedSessionKey()] = [];   // 条目一并清掉，否则面板会因残留 todos 继续显示
    savePlanState();
    planPanel.classList.remove('show', 'open');
    planPanel.classList.remove('running', 'done', 'paused');
    renderPlanBar();
    if (reason) { appendSystem(reason); pushHist({ t: 'system', text: reason }); }
    if (api.stop) { try { api.stop().catch(function () { /* ignore */ }); } catch (e) { /* ignore */ } }
  }

  // 确认执行（待确认阶段的主按钮）
  var planConfirmBtn = document.getElementById('plan-confirm');
  if (planConfirmBtn) planConfirmBtn.addEventListener('click', function (e) {
    if (e && e.stopPropagation) e.stopPropagation();
    confirmPlan();
  });
  // 执行中暂停（暂停 = 立即中止任务，回到待确认）
  var planToggleBtn = document.getElementById('plan-toggle');
  if (planToggleBtn) planToggleBtn.addEventListener('click', function (e) {
    if (e && e.stopPropagation) e.stopPropagation();
    if (!planState || planState.phase !== 'exec') return;
    planState.elapsed = planElapsedMs();
    planState.startedAt = 0;
    planState.phase = 'confirm';   // 回到闸门：要重新确认才继续
    cancelGoalNudge();
    markAborted();
    setStatus('就绪', 'ready');
    savePlanState(); renderPlanBar();
    appendSystem('执行已暂停，已回到待确认状态');
    pushHist({ t: 'system', text: '执行已暂停，已回到待确认状态' });
    if (api.stop) { try { api.stop().catch(function () { /* ignore */ }); } catch (e2) { /* ignore */ } }
  });
  var planExitBtn = document.getElementById('plan-exit');
  if (planExitBtn) planExitBtn.addEventListener('click', function (e) {
    if (e && e.stopPropagation) e.stopPropagation();
    exitPlanMode('已退出计划模式，当前任务已中止');
  });

  if (planPanel) {
    document.getElementById('plan-head').addEventListener('click', function () { planPanel.classList.toggle('open'); });
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // 工具分类（用于配色）：file/search/exec/net/db/browser/plan/mem/snap/mcp/agent/misc
  var TOOL_CATS = {
    read: 'file', readLines: 'file', write: 'file', edit: 'file', deleteFile: 'file', attachFile: 'file',
    glob: 'search', grep: 'search',
    bash: 'exec', pwsh: 'exec',
    webFetch: 'net', mysql: 'db',
    openBrowserWindow: 'browser', injectJS: 'browser',
    runAgent: 'agent', runAgents: 'agent',
    todoWrite: 'plan', goalDone: 'plan', nameConversation: 'plan',
    remember: 'mem', forgetMemory: 'mem',
    createSnapshot: 'snap', listSnapshots: 'snap', restoreSnapshot: 'snap'
  };
  // 工具名 → 线性图标（内联 SVG path，16×16 stroke=currentColor）。
  var TOOL_PATHS = {
    read: '<path d="M8 3.6C6.7 2.7 4.7 2.6 3.2 3.1v8.7c1.5-.5 3.5-.4 4.8.5 1.3-.9 3.3-1 4.8-.5V3.1c-1.5-.5-3.5-.4-4.8.5z"/><path d="M8 3.6v9.2"/>',
    readLines: '<path d="M8 3.6C6.7 2.7 4.7 2.6 3.2 3.1v8.7c1.5-.5 3.5-.4 4.8.5 1.3-.9 3.3-1 4.8-.5V3.1c-1.5-.5-3.5-.4-4.8.5z"/><path d="M8 3.6v9.2"/>',
    write: '<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/><path d="M8 7.6v4M6.6 10.2L8 11.6l1.4-1.4"/>',
    edit: '<path d="M11.2 2.6l2.2 2.2-7.4 7.4-3 .8.8-3z"/><path d="M9.5 4.3l2.2 2.2"/>',
    deleteFile: '<path d="M3 4h10"/><path d="M6 4V2.8h4V4"/><path d="M4.5 4l.6 9h5.8l.6-9"/><path d="M6.6 6.5v4M9.4 6.5v4"/>',
    attachFile: '<path d="M10.7 7.2l-4.1 4.1a2 2 0 0 1-2.9-2.9l4.7-4.7a3.2 3.2 0 0 1 4.5 4.5l-4.7 4.7a4.4 4.4 0 0 1-6.2-6.2l4-4"/>',
    glob: '<path d="M2 4.6c0-.8.7-1.5 1.5-1.5h2.6l1.4 1.8h5c.8 0 1.5.7 1.5 1.5v4.9c0 .8-.7 1.5-1.5 1.5h-9c-.8 0-1.5-.7-1.5-1.5z"/>',
    grep: '<circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2l3.3 3.3"/>',
    bash: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M5 6.6l2 1.9-2 1.9M8.8 10.6h3"/>',
    pwsh: '<rect x="2.5" y="3" width="11" height="8" rx="1.5"/><path d="M6 13.5h4M8 11v2.5"/>',
    webFetch: '<circle cx="8" cy="8" r="5.8"/><path d="M2.2 8h11.6"/><path d="M8 2.2c2.1 2.2 2.1 9.4 0 11.6-2.1-2.2-2.1-9.4 0-11.6z"/>',
    mysql: '<ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4"/><path d="M3 8c0 1.1 2.2 2 5 2s5-.9 5-2"/>',
    openBrowserWindow: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2 6h12"/><path d="M4.3 4.5h.5M6.3 4.5h.5"/>',
    injectJS: '<path d="M9.2 1.8L4 9h3.4L6.8 14.2 12 7H8.6z"/>',
    runAgent: '<rect x="3.4" y="6" width="9.2" height="6.6" rx="2.2"/><path d="M8 6V3.9"/><circle cx="8" cy="2.9" r="1"/><circle cx="6.3" cy="8.7" r=".7"/><circle cx="9.7" cy="8.7" r=".7"/><path d="M6.8 10.8h2.4"/><path d="M2.1 8.5v1.6M13.9 8.5v1.6"/>',
    runAgents: '<rect x="2" y="6.3" width="6.1" height="5.4" rx="1.8"/><path d="M5.05 6.3V4.6"/><circle cx="5.05" cy="3.8" r=".8"/><circle cx="3.9" cy="8.9" r=".5"/><circle cx="6.2" cy="8.9" r=".5"/><rect x="8.5" y="4.4" width="5.6" height="5" rx="1.6"/><path d="M11.3 4.4V2.9"/><circle cx="11.3" cy="2.2" r=".7"/><circle cx="10.5" cy="6.9" r=".45"/><circle cx="12.1" cy="6.9" r=".45"/>',
    todoWrite: '<rect x="3" y="2.5" width="10" height="11" rx="1.5"/><path d="M5.4 6.2l1.2 1.2 2.2-2.2"/><path d="M5.4 10.6l1.2 1.2 2.2-2.2"/><path d="M10.2 6.4h.5M10.2 10.8h.5"/>',
    goalDone: '<circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2.4"/><circle cx="8" cy="8" r=".6"/>',
    nameConversation: '<path d="M2.5 8.6l6.1-6.1h4.4c.6 0 1 .4 1 1v4.4l-6.1 6.1c-.4.4-1 .4-1.4 0L2.5 10c-.4-.4-.4-1 0-1.4z"/><circle cx="10.6" cy="5.4" r=".9"/>',
    remember: '<path d="M4 2.5h8c.6 0 1 .4 1 1V14l-5-2.6L3 14V3.5c0-.6.4-1 1-1z"/>',
    forgetMemory: '<path d="M4 2.5h8c.6 0 1 .4 1 1V14l-5-2.6L3 14V3.5c0-.6.4-1 1-1z"/>',
    createSnapshot: '<rect x="2" y="4.5" width="12" height="8.5" rx="1.5"/><path d="M5.6 4.5l.9-1.8h3l.9 1.8"/><circle cx="8" cy="8.6" r="2.4"/>',
    listSnapshots: '<rect x="2" y="4.5" width="12" height="8.5" rx="1.5"/><path d="M5.6 4.5l.9-1.8h3l.9 1.8"/><circle cx="8" cy="8.6" r="2.4"/>',
    restoreSnapshot: '<rect x="2" y="4.5" width="12" height="8.5" rx="1.5"/><path d="M5.6 4.5l.9-1.8h3l.9 1.8"/><circle cx="8" cy="8.6" r="2.4"/>',
    __mcp: '<path d="M6 2.2v3M10 2.2v3"/><path d="M4.6 5.2h6.8v2.9a3.4 3.4 0 0 1-6.8 0z"/><path d="M8 11.5v2.3"/>',
    __default: '<path d="M11.4 2.4a3.4 3.4 0 0 0-4.4 4.4L2.6 11.2a1.3 1.3 0 0 0 1.8 1.8l4.4-4.4a3.4 3.4 0 0 0 4.4-4.4L11 5.6l-1.6-1.6z"/>'
  };
  function toolCat(name) {
    if (Object.prototype.hasOwnProperty.call(TOOL_CATS, name)) return TOOL_CATS[name];
    return /^mcp/i.test(String(name)) ? 'mcp' : 'misc';
  }
  var __iconSeq = 0;
  function toolIcon(name) {
    var cat = toolCat(name);
    var p = Object.prototype.hasOwnProperty.call(TOOL_PATHS, name)
      ? TOOL_PATHS[name]
      : (cat === 'mcp' ? TOOL_PATHS.__mcp : TOOL_PATHS.__default);
    // Agent 代理：紫→粉渐变描边，最醒目
    if (cat === 'agent') {
      var gid = 'ckag' + (++__iconSeq);
      return '<svg viewBox="0 0 16 16" fill="none" stroke="url(#' + gid + ')" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
        '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="1" y2="1">' +
        '<stop offset="0" stop-color="#ff7a7a"/><stop offset="1" stop-color="#ef4444"/></linearGradient></defs>' + p + '</svg>';
    }
    return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' + p + '</svg>';
  }

  /** 多行文本域自动增高（内容多高，框多高；上限由 max-height 控制） */
  function autoGrowTextarea(ta) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 200) + 'px';
  }

  // Markdown → HTML：用 marked（GFM）
  // fail-closed：消毒器（CuckooSanitize）不可用时绝不放行未消毒的 marked HTML，
  // 一律降级为下方纯文本回退分支（带一次性 warn 便于排查）。
  var _cuckooSanitizeWarned = false;
  function warnSanitizerMissing() {
    if (_cuckooSanitizeWarned) return;
    _cuckooSanitizeWarned = true;
    console.warn('[cuckoo] HTML 消毒器不可用，渲染降级为纯文本（fail-closed）');
  }
  // ===== 代码块增强（语法着色 + 语言标签 + 独立复制）=====
  // 为什么统一挂在 renderMarkdown 出口：正文渲染有 6 个入口（流式节流帧、finished 帧、
  // assistant-done、历史恢复等），全部走 innerHTML 全量重建。若在每个入口分别加后处理，
  // 必然漏一处；复制按钮的监听也会随每帧重建丢失。故：
  //   - 结构增强（包 wrapper + 头栏）在出口一次做完，所有入口自动生效；
  //   - 点击走 #stream 上的事件委托（绑一次），重建不影响。
  var CODE_COPY_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/></svg>';

  /** 对单个 <code> 做语法着色；失败一律降级（绝不让高亮异常吞掉代码） */
  function highlightCodeEl(codeEl) {
    var hl = window.hljs;
    if (!hl || typeof hl.highlight !== 'function') return;
    var raw = codeEl.textContent || '';
    if (!raw.trim()) return;
    var cls = codeEl.className || '';
    var m = /language-([a-zA-Z0-9_+-]+)/.exec(cls);
    var lang = m ? m[1].toLowerCase() : '';
    var out = null;
    try {
      if (lang && typeof hl.getLanguage === 'function' && hl.getLanguage(lang)) {
        out = hl.highlight(raw, { language: lang, ignoreIllegals: true });
      } else if (!lang) {
        out = hl.highlightAuto(raw);
      }
    } catch (e) { out = null; }
    // 未知语言（如 cuckoo）→ 不高亮，保留原样文本
    if (!out || typeof out.value !== 'string') return;
    codeEl.innerHTML = out.value;
    codeEl.classList.add('hljs');
    if (out.language) codeEl.setAttribute('data-lang', out.language);
  }

  /** 把 marked 产出的 <pre><code> 包成「头栏 + 代码」结构；幂等 */
  function decorateCodeBlocks(container) {
    if (!container) return;
    var pres = container.querySelectorAll('pre');
    for (var i = 0; i < pres.length; i++) {
      var pre = pres[i];
      var parent = pre.parentNode;
      if (!parent) continue;
      if (parent.classList && parent.classList.contains('code-wrapper')) continue; // 已增强
      // 空代码块（剥离工具块后常见的残留）不增强，交给 removeEmptyPres 清掉，
      // 否则会留下一个只有头栏、没有内容的空壳
      if (!String(pre.textContent || '').trim()) continue;
      var codeEl = pre.querySelector('code');
      var langLabel = 'CODE';
      if (codeEl) {
        var m = /language-([a-zA-Z0-9_+-]+)/.exec(codeEl.className || '');
        if (m) langLabel = m[1].toUpperCase();
        highlightCodeEl(codeEl);
      }
      var wrapper = document.createElement('div');
      wrapper.className = 'code-wrapper';
      var header = document.createElement('div');
      header.className = 'code-header';
      header.innerHTML = '<span class="code-lang">' + esc(langLabel) + '</span>' +
        '<button class="code-copy-btn" type="button" data-ck-copy="1" aria-label="复制代码">' +
        CODE_COPY_ICON + '<span>复制</span></button>';
      parent.insertBefore(wrapper, pre);
      wrapper.appendChild(header);
      wrapper.appendChild(pre);
    }
  }

  /** 复制按钮的事件委托（#stream 只需绑一次） */
  function bindCodeCopyDelegation(root) {
    if (!root) return;
    root.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.code-copy-btn') : null;
      if (!btn) return;
      e.stopPropagation();
      var wrap = btn.closest('.code-wrapper');
      var codeEl = wrap ? wrap.querySelector('pre code') : null;
      var text = codeEl ? codeEl.textContent : '';
      if (!text) return;
      var done = function (ok) {
        var label = btn.querySelector('span');
        btn.classList.toggle('copied', ok);
        if (label) label.textContent = ok ? '已复制' : '复制失败';
        setTimeout(function () {
          btn.classList.remove('copied');
          if (label) label.textContent = '复制';
        }, 1500);
      };
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
        } else {
          var ta = document.createElement('textarea');
          ta.value = text; document.body.appendChild(ta); ta.select();
          document.execCommand('copy'); document.body.removeChild(ta);
          done(true);
        }
      } catch (_) { done(false); }
    });
  }

  // 给已生成的 HTML 字符串做代码块增强：用 <template> 解析 → 增强 → 序列化
  var _codeTpl = null;
  function enhanceCodeBlocksHtml(html) {
    if (!html || html.indexOf('<pre') === -1) return html; // 无代码块：零开销
    try {
      if (!_codeTpl) _codeTpl = document.createElement('template');
      _codeTpl.innerHTML = html;
      decorateCodeBlocks(_codeTpl.content);
      return _codeTpl.innerHTML;
    } catch (e) {
      return html; // 增强失败不影响正文展示
    }
  }

  function renderMarkdown(text) {
    var src = String(text == null ? '' : text);
    if (!src) return '';
    // 提取数学（$$...$$ 块级、$...$ 行内），用 KaTeX 渲染，避免被 marked 处理破坏
    var maths = [];
    function renderMath(tex, display) {
      try {
        if (typeof window.katex !== 'undefined' && window.katex.renderToString) {
          return window.katex.renderToString(tex, { displayMode: display, throwOnError: false });
        }
      } catch (e) { /* ignore */ }
      return '<code>' + esc((display ? '$$' : '$') + tex + (display ? '$$' : '$')) + '</code>';
    }
    src = src.replace(/\$\$([\s\S]+?)\$\$/g, function (m, tex) {
      maths.push(renderMath(tex.trim(), true));
      return '@@MATH' + (maths.length - 1) + '@@';
    });
    src = src.replace(/\$([^\$\n]+?)\$/g, function (m, tex) {
      maths.push(renderMath(tex.trim(), false));
      return '@@MATH' + (maths.length - 1) + '@@';
    });
    try {
      var sanitizerOk = !!(window.CuckooSanitize && typeof window.CuckooSanitize.sanitizeHtml === 'function');
      if (!sanitizerOk) warnSanitizerMissing();
      if (window.marked && typeof window.marked.parse === 'function' && sanitizerOk) {
        src = window.marked.parse(src, { gfm: true, breaks: true });
        // E-002：marked 输出先过白名单 sanitizer。此时 @@MATHn@@ 是纯文本占位，
        // 会被完整保留；随后才恢复 KaTeX 受信 HTML（顺序不可调换）。
        src = window.CuckooSanitize.sanitizeHtml(src);
        src = src.replace(/@@MATH(\d+)@@/g, function (m, idx) { return maths[+idx] || ''; });
        // 代码块增强放在 sanitizer 与数学恢复之后：此时 HTML 已可信，
        // 增强只会插入固定的头栏结构，不引入外部内容。
        return enhanceCodeBlocksHtml(src);
      }
    } catch (e) { /* 解析失败回退纯文本 */ }
    // 回退：还原数学为字面文本（剥掉 KaTeX HTML 标签）
    src = src.replace(/@@MATH(\d+)@@/g, function (m, idx) { return (maths[+idx] || m).replace(/<\/?[^>]+>/g, ''); });
    return '<p>' + esc(src).replace(/\n/g, '<br>') + '</p>';
  }

  // force=true 时总是滚到底；否则仅在用户仍"跟随底部"时才跟随（不打扰往上翻看）
  // pinBottom 记录用户是否跟随底部：
  //   - 用户在底部附近（含点击回到底部按钮、程序化滚动）→ true
  //   - 用户主动向上滚动离开底部 → false
  // 用状态位而非实时 isNearBottom() 判定，避免内容瞬时增长超过阈值时被误判为
  // "已离开底部"，导致刚点击回到底部后马上又弹出按钮。
  var pinBottom = true;
  // 上一次已知的 scrollTop：用于区分"用户主动上滚"与"内容增长导致的被动 scroll"。
  // 必须在 scrollBottom（其内部也会写）之前声明，避免 TDZ / undefined 比较。
  var _lastScrollTop = 0;
  // 程序化改变内容高度（如工具卡折叠）时，浏览器的 scrollTop clamp 会触发 scroll 事件，
  // 从而错误地把 pinBottom 改成 true（把正在看的历史位置拉到底）。用此标志抑制该副作用。
  var suppressPin = false;
  function isNearBottom() {
    return (stream.scrollHeight - stream.scrollTop - stream.clientHeight) < 90;
  }
  // 右侧对话导航跟随正文滚到底：导航自身也是独立滚动容器（max-height 72% + overflow-y auto），
  // 消息轮数多时最新的锚点会被挤到可视区外，看不到。正文贴底时同步把导航也滚到底。
  // 只单向同步（正文→导航），用户仍可单独在导航上滚轮查看历史锚点。
  function syncConvNavBottom() {
    var el = null;
    try { el = getConvNavEl(); } catch (e) { /* 尚未初始化 */ }
    if (!el || !el.classList.contains('show')) return;
    // 仅当导航真的可滚（内容超出可视高度）时才写，避免无谓 reflow
    if (el.scrollHeight > el.clientHeight + 2) {
      el.scrollTop = el.scrollHeight;
    }
  }
  // rAF 合并滚动：流式每帧都调 scrollBottom，直接设 scrollTop 会每帧强制 reflow；
  // 一帧内多次调用合并为一次，减少长回复下的布局抖动（配合 hook 节流降低）。
  // _scrollForce：本帧内是否有 force 请求（即便 pinBottom 中途被用户上滚改 false，force 仍要滚）。
  var _scrollRaf = null;
  var _scrollForce = false;
  function scrollBottom(force) {
    if (force || pinBottom) {
      _scrollForce = _scrollForce || !!force;
      pinBottom = true;
      // 页面隐藏时 rAF 被浏览器挂起：_scrollRaf 一旦置值就永不回调，
      // 而 _scrollRaf 是"本帧已排"的合并标记 → 后续所有调用全部 return，
      // 流式滚底彻底死锁（实测踩过）。hidden 时直接同步写，无需合并/动画。
      if (document.hidden) {
        _scrollForce = false;
        stream.scrollTop = stream.scrollHeight;
        _lastScrollTop = stream.scrollTop;
        syncConvNavBottom();
        updateScrollBtn();
        return;
      }
      if (_scrollRaf) return; // 本帧已排，合并
      _scrollRaf = requestAnimationFrame(function () {
        _scrollRaf = null;
        var must = _scrollForce;
        _scrollForce = false;
        // 关键：rAF 内重新校验。若这帧内用户已上滚（pinBottom 变 false）且非 force，
        // 则放弃滚底，避免把正在翻历史的用户弹回底部。
        if (!must && !pinBottom) { updateScrollBtn(); return; }
        stream.scrollTop = stream.scrollHeight;
        _lastScrollTop = stream.scrollTop;
        syncConvNavBottom();
        updateScrollBtn();
      });
    } else {
      updateScrollBtn();
    }
  }

  // 折叠/展开思考块或工具卡时，内容高度会变化。仅在贴底时逐帧跟随底部；
  // 非贴底时用「滚动锚点」保持视口内容不动：优先锚定卡片顶部（卡片可见时），
  // 卡片已滚出视口则锚定它后面的第一个元素。展开会把后面内容推下去，
  // 折叠会把后面内容拉上来，两个方向都按锚点位移反向补偿 scrollTop。
  // 旧实现只补偿 scrollHeight 的收缩，展开时差值为负被 max(0) 吞掉，导致上方卡片展开必跳。
  var _collapseFollowRaf = null;
  var _collapseGen = 0;
  function captureCollapseAnchor(el) {
    var streamTop = stream.getBoundingClientRect().top;
    var elTop = el.getBoundingClientRect().top;
    if (elTop >= streamTop - 2) {
      return { node: el, top: elTop };
    }
    var next = el.nextElementSibling;
    // 工具卡外层还有一个 .tool 包裹；卡片自身没有后继时，视口里真正跟在后头的是包裹层的下一个兄弟。
    if (!next && el.parentElement && el.parentElement !== stream) next = el.parentElement.nextElementSibling;
    if (next && next.getClientRects().length) return { node: next, top: next.getBoundingClientRect().top };
    // 后继元素还没布局（例如思考块折叠的同一帧正文容器才 display:block），
    // 不能拿 0 当锚点，否则会把视口猛拽一下；退回锚定元素自身。
    return { node: el, top: elTop };
  }
  function followCollapse(ms, pinned, anchor, fallback) {
    if (_collapseFollowRaf) { try { cancelAnimationFrame(_collapseFollowRaf); } catch (_) {} _collapseFollowRaf = null; }
    var end = performance.now() + Math.max(80, ms);
    var startH = fallback ? fallback.height : stream.scrollHeight;
    var startTop = fallback ? fallback.top : stream.scrollTop;
    function step() {
      if (pinned && pinBottom) {
        stream.scrollTop = stream.scrollHeight;
      } else if (anchor && anchor.node && anchor.node.isConnected) {
        var delta = anchor.node.getBoundingClientRect().top - anchor.top;
        if (Math.abs(delta) > 0.5) stream.scrollTop += delta;
      } else if (fallback && fallback.above) {
        // 没有后继元素（整段内容在视口上方）：按总高度变化的有符号差值补偿。
        stream.scrollTop = Math.max(0, startTop + (stream.scrollHeight - startH));
      }
      _lastScrollTop = stream.scrollTop;
      if (performance.now() < end) {
        _collapseFollowRaf = requestAnimationFrame(step);
      } else {
        _collapseFollowRaf = null;
        syncConvNavBottom();
        updateScrollBtn();
      }
    }
    _collapseFollowRaf = requestAnimationFrame(step);
  }
  /**
   * 内容高度增长过渡期间（工具卡入场展开 / 结果区填充 / 思考块自动展开）的贴底跟随：
   * ms 内逐帧把 scrollTop 写到底部，防止"跟随底部"的用户被高度突变甩到页面中间。
   * 未贴底（用户在自由翻看历史）则不跟随；每帧同步 _lastScrollTop，
   * 避免 scroll 事件里"scrollTop 变小=用户上滚"的判据把这种程序化滚动误判为用户操作。
   */
  var _growFollowRaf = null;
  var _growFollowEnd = 0;
  function followBottomGrow(ms) {
    if (!pinBottom) return;
    if (_growFollowRaf) { try { cancelAnimationFrame(_growFollowRaf); } catch (_) {} _growFollowRaf = null; }
    _growFollowEnd = performance.now() + Math.max(80, ms);
    function step() {
      stream.scrollTop = stream.scrollHeight;
      _lastScrollTop = stream.scrollTop;
      if (pinBottom && performance.now() < _growFollowEnd) {
        _growFollowRaf = requestAnimationFrame(step);
      } else {
        _growFollowRaf = null;
        syncConvNavBottom();
        updateScrollBtn();
      }
    }
    _growFollowRaf = requestAnimationFrame(step);
  }
  /** 工具卡入场：双 rAF 从折叠补到展开（触发 max-height 过渡），并跟底 */
  function playToolEnter(card) {
    if (!card) return;
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        if (card.isConnected && !card.classList.contains('open')) card.classList.add('open');
      });
    });
    followBottomGrow(340);
  }
  /** 平滑切换 open 状态；折叠前后不产生视口跳变 */
  function toggleDetail(el, cls, ms) {
    if (!el) return;
    var gen = ++_collapseGen;
    var duration = Math.max(80, ms || 220);
    var wasPinned = pinBottom;
    var anchor = captureCollapseAnchor(el);
    var streamTop = stream.getBoundingClientRect().top;
    var elTop = el.getBoundingClientRect().top;
    var aboveViewport = elTop < streamTop - 2;
    var fallback = { height: stream.scrollHeight, top: stream.scrollTop, above: aboveViewport };
    suppressPin = true;
    el.classList.toggle(cls);
    followCollapse(duration, wasPinned, anchor, fallback);
    setTimeout(function () {
      if (gen !== _collapseGen) return;
      if (wasPinned && pinBottom) {
        stream.scrollTop = stream.scrollHeight;
        _lastScrollTop = stream.scrollTop;
      } else if (anchor && anchor.node && anchor.node.isConnected) {
        var delta = anchor.node.getBoundingClientRect().top - anchor.top;
        if (Math.abs(delta) > 0.5) stream.scrollTop += delta;
        pinBottom = false;
      } else if (aboveViewport) {
        stream.scrollTop = Math.max(0, fallback.top + (stream.scrollHeight - fallback.height));
        pinBottom = false;
      } else {
        pinBottom = false;
      }
      _lastScrollTop = stream.scrollTop;
      suppressPin = false;
      syncConvNavBottom();
      updateScrollBtn();
    }, duration + 30);
  }

  // 稳定贴底：用于初次打开窗口、历史恢复、会话切换、窗口组迁移等场景。
  // 解决主进程初始 bounds 为 0、异步 layoutView 导致视口延迟撑大、
  // 以及 Markdown 复杂排版逐帧撑高时，内容停在顶部且 pinBottom 被误判关停的 Bug。
  var _settleTimer = null;
  var _settleCleanup = null;
  // 代次：settleScrollBottom 可能被连续调用（如快速切两次会话、初始化后又立即切会话），
  // 上一次已入队的 requestAnimationFrame(step) 无法用 clearTimeout 取消，会在下一次
  // settle 启动后继续执行，与新循环互相覆写 scrollTop 并提前 abort。每次启动自增代次，
  // 旧循环的所有回调在入口校验代次，发现已过期立即静默退出。
  var _settleGen = 0;
  // 辅助判据（覆盖拖拽滚动条）：记录上一次写入后的 scrollTop/scrollHeight/clientHeight。
  // 仅当 scrollHeight 与 clientHeight 均未变时才比较 scrollTop——视口撑大（clientHeight 变）
  // 或内容撑高（scrollHeight 变）会触发浏览器对 scrollTop 的自动 clamp，这不是用户滚动，
  // 若无条件比较 scrollTop 会误判为"用户上滚"而中止 settle（正是本功能要修复的场景）。
  var _settleExpectTop = -1;
  var _settleExpectHeight = -1;
  var _settleExpectClient = -1;
  /** 清空 settle 的期望值（模块级，供 fastScrollTo 等外部逻辑复用） */
  function resetExpectVars() {
    _settleExpectTop = -1;
    _settleExpectHeight = -1;
    _settleExpectClient = -1;
  }

  function settleScrollBottom(force) {
    if (force) pinBottom = true;
    if (!pinBottom) return;
    suppressPin = true;
    var retries = 0;
    var maxRetries = 8;
    _settleGen++;
    var myGen = _settleGen;
    if (_settleTimer) { clearTimeout(_settleTimer); _settleTimer = null; }
    if (_settleCleanup) { _settleCleanup(); _settleCleanup = null; }
    // 清掉上一轮残留的期望值：否则新一轮第一次 step 会拿旧值比较 scrollTop，
    // 若期间视口撑大导致 scrollTop 被 clamp，会误判"用户上滚"直接 abort。
    resetExpect();

    function cleanupListeners() {
      if (_settleCleanup) { _settleCleanup(); _settleCleanup = null; }
    }
    function resetExpect() {
      _settleExpectTop = -1;
      _settleExpectHeight = -1;
      _settleExpectClient = -1;
    }
    function abort() {
      if (myGen !== _settleGen) return; // 旧循环，已被新 settle 取代，不干扰新状态
      if (_settleTimer) { clearTimeout(_settleTimer); _settleTimer = null; }
      resetExpect();
      suppressPin = false;
      pinBottom = false; // 用户已主动离开底部
      cleanupListeners();
      updateScrollBtn();
    }

    // 主判据：明确的用户滚动意图（滚轮/触屏滑动/方向键）→ 立即停手，尊重用户。
    // 相比比较 scrollTop 绝对值，这不会被视口撑大/内容撑高导致的浏览器 clamp 误触发。
    function onUserIntent() { abort(); }
    function onKeydown(e) {
      // 输入框/可编辑区内的按键是编辑操作（移动光标、Home 到行首），不是"滚动主区域"意图。
      // keydown 挂在 window 上，若不排除，打开会话后 1.8s 内在输入框按方向键会误中止 settle。
      var t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') abort();
    }
    stream.addEventListener('wheel', onUserIntent, { passive: true });
    stream.addEventListener('touchmove', onUserIntent, { passive: true });
    window.addEventListener('keydown', onKeydown);
    _settleCleanup = function () {
      stream.removeEventListener('wheel', onUserIntent);
      stream.removeEventListener('touchmove', onUserIntent);
      window.removeEventListener('keydown', onKeydown);
    };

    // 调度下一帧：可见时用 rAF（顺滑），隐藏时 rAF 不触发（浏览器暂停），
    // 必须降级到 setTimeout，否则 suppressPin 会永久卡在 true（实测踩过）。
    function scheduleStep(fn) {
      if (document.hidden) {
        _settleTimer = setTimeout(fn, 16);
      } else {
        requestAnimationFrame(fn);
      }
    }

    function step() {
      if (myGen !== _settleGen) return; // 已被更新的 settle 取代
      // 页面隐藏时 rAF 挂起、setTimeout 被节流到 ~600ms；此时用户看不到，
      // 滚动动作无意义，直接一次性完成（省 4 秒延迟 + 避免 suppressPin 长期为真）。
      if (document.hidden) {
        stream.scrollTop = stream.scrollHeight;
        resetExpect();
        suppressPin = false;
        cleanupListeners();
        syncConvNavBottom();
        updateScrollBtn();
        return;
      }
      if (!pinBottom) {
        resetExpect();
        suppressPin = false;
        cleanupListeners();
        updateScrollBtn();
        return;
      }
      // 辅助判据：布局未变（scrollHeight 与 clientHeight 都相等）时，若 scrollTop 明显小于
      // 上次写入值，判定为用户拖拽滚动条；布局变了则跳过比较，交由主判据兜底。
      if (_settleExpectTop >= 0
          && _settleExpectHeight === stream.scrollHeight
          && _settleExpectClient === stream.clientHeight
          && stream.scrollTop < _settleExpectTop - 90) {
        abort();
        return;
      }
      stream.scrollTop = stream.scrollHeight;
      _settleExpectTop = stream.scrollTop;
      _settleExpectHeight = stream.scrollHeight;
      _settleExpectClient = stream.clientHeight;
      updateScrollBtn();
      retries++;
      if (retries < maxRetries) {
        if (retries <= 3) {
          scheduleStep(step);
        } else {
          _settleTimer = setTimeout(step, retries * 60);
        }
      } else {
        resetExpect();
        suppressPin = false;
        cleanupListeners();
        stream.scrollTop = stream.scrollHeight;
        pinBottom = true;
        // 同步 _lastScrollTop：settle 写入了 scrollTop，若不更新，scroll 事件里的
        // "cur < _lastScrollTop - 1" 判据会用旧值比较，可能误判用户上滚
        _lastScrollTop = stream.scrollTop;
        syncConvNavBottom();
        updateScrollBtn();
      }
    }
    scheduleStep(step);
  }
  var scrollBtn = null;
  function updateScrollBtn() {
    if (!scrollBtn) return;
    if (pinBottom) scrollBtn.classList.remove('show');
    else scrollBtn.classList.add('show');
  }
  function clearEmpty() { if (empty && empty.parentNode) { empty.parentNode.removeChild(empty); empty = null; } }

  var progressEl = document.getElementById('progress');
  var generating = false;
  var lastActivityAt = Date.now();

  /** 对话是否在运行：模型生成中，或工具正在执行（工具执行期间任务同样没结束） */
  function isBusy() { return generating || toolRunningCount > 0; }

  // 工具执行秒数：工具运行中在状态条实时显示已执行时长，便于判断"还在跑"还是"卡了"
  var toolTickTimer = null;
  var toolStartAt = 0;
  function startToolTick() {
    if (toolTickTimer) return; // 已有计时（多工具并行时从第一个开始）
    toolStartAt = Date.now();
    toolTickTimer = setInterval(function () {
      if (toolRunningCount <= 0) { stopToolTick(); return; }
      // 只改文字，绝不能走 setStatus —— 它会把 generating 置 true，
      // 导致工具结束后状态卡在「生成中…」（工具运行 ≠ 模型在生成）。
      if (statusEl && statusText && statusEl.classList.contains('busy')) {
        var sec = Math.floor((Date.now() - toolStartAt) / 1000);
        statusText.innerHTML = '工具执行中 ' + escapeSecHtml(sec) + '…';
        // 状态与耗时同一行：「工具执行中 7s」
        petBubble((toolRunningCount > 1 ? '工具执行中 ×' + toolRunningCount : '工具执行中') + ' ' + petSec(sec), true, 0, true);
        petMood('working');
      }
    }, 1000);
  }
  function stopToolTick() {
    if (toolTickTimer) { clearInterval(toolTickTimer); toolTickTimer = null; }
  }

  // 结果待发送秒数：工具跑完 → 结果真正发出之间是拟人化延迟（6~16s，由发送节奏设置决定）。
  // 这段时间 AI 页面没在生成，必须显式标注，否则状态栏只会停在「生成中…」骗用户。
  // 与遮罩同语义：工具耗时定格 + 延迟单独计时。
  var sendTickTimer = null;
  var sendStartAt = 0;
  var sendExecSec = 0;
  function escapeSecHtml(sec) { return '<b>' + sec + 's</b>'; }
  // 「结果待发送」期间的动画轮换：听音乐 / 抱着结果 / 比心 / 搭积木，每 SEND_ANIM_SWAP_SEC 秒换一次。
  // 这段是拟人化延迟（AI 页面并没有在生成），若沿用 thinking 的动画，
  // 用户看到的就是"生成中"和"等待发送"长得一模一样、且一动不动。
  var SEND_ANIM_SWAP_SEC = 4;
  // 池子混合两类动画：
  //  - 循环动画（juggling / carrying）走 setState，常驻播；
  //  - 一次性动画（react-double / building，pack 里 loop:false）必须走 react，
  //    否则 setState 会让它定格在最后一帧不动。
  var SEND_ANIM_POOL = ['juggling', 'carrying', 'react-double', 'building'];
  var SEND_ONESHOT = { 'react-double': 1, 'building': 1 };
  var lastSendAnim = null;   // 已播动画名，防同一动画被每秒重复触发
  // 长暂停下排文案：第几次触发 · 本次共多久 · 等待发送已走多少秒。waitSec 由调用方传入当前等待秒数。
  function pauseStatusText(waitSec) {
    var count = typeof pauseCount === 'number' && pauseCount > 0 ? pauseCount : 1;
    var pauseSec = Math.max(1, Math.round(pauseDurationMs / 1000));
    var wait = typeof waitSec === 'number' ? waitSec : (sendStartAt > 0 ? Math.floor((Date.now() - sendStartAt) / 1000) : 0);
    return '触发随机概率延迟 第<b>' + count + '</b>次 · 共<b>' + pauseSec + '秒</b> · 等待发送 <b>' + wait + '秒</b>';
  }
  function renderSendTick() {
    if (!statusText) { stopSendTick(); return; }
    if (statusEl) statusEl.classList.add('sending');
    var totalPauseSec = Math.max(1, Math.round(pauseDurationMs / 1000));
    var sendSec = sendStartAt > 0 ? Math.floor((Date.now() - sendStartAt) / 1000) : 0;
    statusText.innerHTML = sendPauseActive
      ? ('随机长暂停中（第 ' + escapeSecHtml(pauseCount || 1) + ' 次 · 共 ' + escapeSecHtml(totalPauseSec) + 's · 等待 ' + escapeSecHtml(sendSec) + 's）')
      : ('结果待发送（工具 ' + escapeSecHtml(sendExecSec) + ' · 延迟 ' + escapeSecHtml(sendSec) + '）');
    // 先算出本轮动画名，再冒泡：桌面宠物浮窗（独立 BrowserWindow，无法共享 pet 实例）
    // 需要同一动画名才能与纯净模式逐帧同步。经 petBubble 的 hint 通道下发，
    // 分派方式（react: / state:）直接复用下面的 SEND_ONESHOT，保持单一真相源。
    var animName = SEND_ANIM_POOL[Math.floor(sendSec / SEND_ANIM_SWAP_SEC) % SEND_ANIM_POOL.length];
    var animHint = (SEND_ONESHOT[animName] ? 'react:' : 'state:') + animName;
    var bubbleText = sendPauseActive ? pauseStatusText(sendSec) : ('等待发送 ' + petSec(sendSec));
    petBubble(bubbleText, true, 0, true, animHint);
    petMood(sendPauseActive ? 'pausing' : 'waiting');
    // 动画由这里接管（syncPet 在 sendTickTimer 活跃时会主动让路）。
    // 注意：不使用 attention（happy）——那是「一轮任务真正结束」的完成态表情，等待发送时用会误导。
    if (pet) {
      if (animName !== lastSendAnim) {
        lastSendAnim = animName;
        try {
          if (SEND_ONESHOT[animName]) pet.react(animName);   // 一次性：播完回落到 base
          else pet.setState(animName);                        // 循环：直接切 base
        } catch (e) { /* ignore */ }
      }
    }
  }
  function startSendTick(execSec) {
    stopSendTick();
    stopThinkTick();   // 交给 renderSendTick 的 SEND_ANIM_POOL 轮换，两者互斥
    sendExecSec = execSec > 0 ? execSec : 0;
    sendStartAt = Date.now();
    lastSendAnim = null;   // 新一轮等待从池子第一个重新起播
    renderSendTick();
    sendTickTimer = setInterval(function () {
      // 自停判据用业务态而非 DOM class：DOM class 是渲染结果，不该充当状态机。
      // 任务已不再运行（无生成、无工具、且非长暂停）→ 停表，防泄漏。
      if (!statusText || (!generating && toolRunningCount <= 0 && !sendPauseActive)) { stopSendTick(); return; }
      renderSendTick();
    }, 1000);
  }
  function stopSendTick() {
    if (sendTickTimer) { clearInterval(sendTickTimer); sendTickTimer = null; }
    lastSendAnim = null;
    // 退出「结果待发送」态：去掉专用配色类，回到 busy 的琥珀整体色
    if (statusEl) statusEl.classList.remove('sending');
  }

  // ===== 队列"立即发送"：等旧任务停止（尾部事件过去）再发，防回填到新对话 =====
  // 判据：自 stop（及最后一次事件）起持续 AI_STOP_QUIET_MS 无事件，且网页生成状态已停；
  //       超时兜底。aiPageGenerating 来自 bridge 的 ai-state，但 stop 信号会令其乐观置 false，
  //       故不能单用，必须叠加"事件静默期"——旧任务真在吐内容时事件不断，静默期就不满足。
  var aiPageGenerating = false;
  var AI_STOP_POLL_MS = 100;      // 轮询间隔
  // 静默期阈值：从 300 → 500ms。stop() 走 IPC 到主进程再回传，旧任务的工具结果回传
  // （sendCombinedJsResultsToChat 有随机延时）可能晚于 300ms 才被取消/丢弃，
  // 拉长静默期可防止其混入新任务（任务结果回显）。
  var AI_STOP_QUIET_MS = 500;
  var AI_STOP_WAIT_MAX_MS = 3000; // 超时兜底：网页异常不停时，最多等这么久后照常发

  // 中止抑制：锁在"任务代次"上而非墙上时间 —— 中止后迟到的旧任务事件被忽略，
  // 但用户发起新任务（或被显式认领的新一轮）会自增代次，立即恢复正常忙碌判定。
  var abortEpoch = 0;      // 每次中止自增；事件/状态先记下它属于哪一代
  var abortStamp = 0;      // 最近一次中止时的代次，事件若仍等于它则视为"上一代的尾巴"
  function markAborted() {
    toolRunningCount = 0;
    stopToolTick(); // 立即停表：否则新工具 start 会沿用旧 toolStartAt，秒数跨中止错显
    stopSendTick(); // 同理：中止后不得再显示「结果待发送」
    stopThinkTick(); // 生成中轮换同理：中止后必须停
    stopRetryTick(); // 自动重试倒计时同理：中止后必须停（否则秒数在后台空转）
    abortEpoch++;
    abortStamp = abortEpoch;
  }
  /** 主动发起新动作（发送 / 继续 / 自动续跑）：把当前代次认领为"活的"，旧尾巴不再干扰 */
  function clearAbortSuppression() { abortStamp = 0; }
  function aborted() { return abortStamp !== 0 && abortStamp === abortEpoch; }

  // ===== 宠物（移植自 dsh-go）：状态由运行态派生，不掺业务逻辑 =====
  // 三态映射：工具在跑 → working（按并行数走 pack 的 tiers 档位）；
  //          模型出字 → thinking；其余 → idle（空闲 60s 自动睡觉、偶发 idle-look/idle-spout）。
  var pet = null;
  /**
   * 状态条显隐单点控制。
   *
   * 宠物存在时：状态文案由宠物气泡表达，状态条加 .sr-only 视觉隐藏（DOM 必须保留，
   * 它是 generating / busy 判定链的数据载体，删掉会断）。
   * 宠物不存在时（设置里关掉、或 CuckooPet 创建失败）：状态条显形，作为运行态兜底，
   * 否则用户既看不到气泡也看不到状态，完全不知道任务在不在跑。
   *
   * 只在「宠物实例有无」变化时调用（boot / 销毁），不在每次 setStatus 里重复算。
   */
  function syncStatusVisibility() {
    if (!statusEl) return;
    if (pet) statusEl.classList.add('sr-only');
    else statusEl.classList.remove('sr-only');
  }
  // 生成中阶段的动画轮换：模型出字耗时最长，若一直播 thinking 会显得"卡住不动"。
  // 池子只用"思考系"动画（idle-look 东张西望 / idle-spout 喷水），不侵占等待发送的
  // SEND_ANIM_POOL —— 那是"结果待发送"的视觉信号，混用会让用户分不清阶段。
  // 节奏：thinking 为主，每满 9s 插播一次小动作（约 3.2~3.4s），播完自动回退到 thinking。
  var THINK_ANIM_POOL = ['idle-look', 'idle-spout'];
  var THINK_ANIM_SWAP_SEC = 9;
  var thinkTickTimer = null;
  var thinkStartAt = 0;
  var thinkSeq = 0;    // 已插播次数，用于轮换池内取模
  function startThinkTick() {
    if (thinkTickTimer) return;
    thinkStartAt = Date.now();
    thinkSeq = 0;
    thinkTickTimer = setInterval(function () {
      // 自停判据用业务态：退出生成或进入等待发送，轮换就该让位
      if (!generating || sendTickTimer) { stopThinkTick(); return; }
      var sec = Math.floor((Date.now() - thinkStartAt) / 1000);
      // 基于周期计数判定：避免每秒都调 react，同时免疫 setInterval 偶发漂移跳过整秒
      var cycle = Math.floor(sec / THINK_ANIM_SWAP_SEC);
      if (cycle <= thinkSeq) return;
      thinkSeq = cycle;
      var anim = THINK_ANIM_POOL[(cycle - 1) % THINK_ANIM_POOL.length];
      // 用 react 而非 flash：flash 只查 pack.states（idle-look / idle-spout 不在其中），
      // react 可直接按动画名播，时长取 anim.ms，播完自动回退到 base(thinking)。
      if (pet) { try { pet.react(anim); } catch (e) { /* ignore */ } }
    }, 1000);
  }
  function stopThinkTick() {
    if (thinkTickTimer) { clearInterval(thinkTickTimer); thinkTickTimer = null; }
  }
  var sendPauseActive = false;
  // 本次随机长暂停总时长（毫秒，事件下发）与本轮累计触发次数。
  var pauseDurationMs = 0;
  var pauseCount = 0;
  function syncPet() {
    if (sendPauseActive) {
      petMood('pausing');
      var pauseText = pauseStatusText();
      try { if (api.setPetState) api.setPetState({ state: 'pausing', text: pauseText, sticky: true, html: true, hint: '' }); } catch (e) { /* ignore */ }
      if (pet) { try { pet.bubble(pauseText, true, 0, { html: true }); } catch (e) { /* ignore */ } }
      return;
    }
    if (!pet) return;
    // 「结果待发送」期间动画由 renderSendTick 轮换（SEND_ANIM_POOL）。
    // 这里必须让路：syncBusyIndicators / setStatus 会在等待窗口内被触发，
    // 一旦执行下面的 setState 就会把轮换动画按回 thinking，用户又看到"一动不动"。
    if (sendTickTimer) return;
    if (toolRunningCount > 0) {
      stopThinkTick();
      pet.setState('working', toolRunningCount);
      // 工具刚起跑：占位文案，秒数由 startToolTick 每秒刷新
      petBubble((toolRunningCount > 1 ? '工具执行中 ×' + toolRunningCount : '工具执行中') + ' ' + petSec(0), true, 0, true);
      petMood('working');
    } else if (generating) {
      pet.setState('thinking');
      startThinkTick();          // 模型响应阶段：隔一会儿插播思考系小动作
      // 宠物气泡跟随当前权威状态文案（onStream/setStatus 已设的"模型思考中/输出中"），
      // 不再写死笼统的"生成中…"——否则会把 onStream 刚设的精确三态又覆盖回去。
      var genText = statusText ? statusText.textContent : '';
      var genBubble = /模型思考中|模型输出中/.test(genText) ? genText : '模型思考中…';
      petBubble(genBubble, true);
      petMood(moodGroupOf(genBubble));
    } else {
      stopThinkTick();           // 退出生成态，轮换必须停（防泄漏）
      pet.setState('idle');
      // 空闲时不挂常驻气泡（"就绪"没有信息量，宠物本身已表达）
      try { pet.clearBubble(); } catch (e) { /* ignore */ }
    }
  }
  /** 一次性表情（完成 / 出错）；拿不到宠物包时静默忽略 */
  function flashPet(state) {
    if (!pet) return;
    try { pet.flash(state); } catch (e) { /* ignore */ }
  }
  /**
   * 宠物气泡（原右上角状态条的全部文案迁到这里）。
   * sticky=true 常驻（忙态 + 秒数），false 为瞬时提醒（几秒自动淡出）。
   */
  // 情绪气泡的分组（thinking / working / waiting / writing / idle / done / error）
  var petMoodGroup = 'idle';

  /** 由状态文案推断该配哪一组情绪文案 */
  function moodGroupOf(text) {
    var s = String(text || '');
    if (/工具|执行/.test(s)) return 'working';
    if (/已发送|等待|回传/.test(s)) return 'waiting';
    // 输出正文 = writing（打字情绪）；模型思考中 / 重试限流 = thinking（东张西望）；
    // 保留 /生成|写/ 兜底（历史调用路径可能仍传"生成中"）。
    if (/模型输出中|生成|写/.test(s)) return 'writing';
    if (/模型思考中|重试|限流/.test(s)) return 'thinking';
    if (/出错|失败/.test(s)) return 'error';
    return 'thinking';
  }

  /** 设情绪分组并让宠物随机挑一句（内部有节流，不会狂换） */
  function petMood(group) {
    petMoodGroup = group || 'idle';
    if (!pet) return;
    try { pet.randomMood(petMoodGroup); } catch (e) { /* ignore */ }
  }

  function petBubble(text, sticky, ms, html, animHint) {
    // 桌面宠物窗口（主窗口最小化后独立显示）：文案与纯净模式同源。
    // 下层 = 功能状态（含耗时），上层 = 情绪文案，两层一起下发。
    // animHint：仅「结果待发送」轮播用，格式 'state:<动画名>' / 'react:<动画名>'，
    // 让浮窗按与这里完全相同的方式播（setState vs react）。不传则清空，
    // 否则主进程会沿用上一条 hint（pet-window.ts 的 lastState.hint 记忆语义）。
    try {
      if (api.setPetState) {
        api.setPetState({
          state: sendPauseActive ? 'pausing' : (toolRunningCount > 0 ? 'working' : (generating ? 'thinking' : 'idle')),
          text: text || '',
          sticky: !!sticky,
          html: !!html,
          hint: animHint || '',
        });
      }
    } catch (e) { /* ignore */ }
    if (!pet || !text) return;
    try { pet.bubble(text, sticky, ms, html ? { html: true } : null); } catch (e) { /* ignore */ }
  }
  /** 秒数强调：与状态条同款 <b>（只在数字处加粗，单位跟数字一起） */
  function petSec(sec) { return '<b>' + (sec | 0) + 's</b>'; }

  var lastBusyNotify = false;
  /** 按"对话在运行"统一刷新进度条 / 发送按钮 / 忙状态通知 */
  function syncBusyIndicators() {
    var busy = isBusy();
    syncPet();
    progressEl.className = 'progress' + (busy ? ' on' : '');
    updateSendButton();
    if (busy !== lastBusyNotify) {
      lastBusyNotify = busy;
      try { if (api.setBusy) api.setBusy(busy); } catch (e) { /* ignore */ }
    }
  }

  function setStatus(text, state) {
    // 任何经此入口的状态改写都意味着「结果待发送」窗口结束：
    // 否则 sendTick 下一秒会把状态栏刷回「结果待发送」，覆盖「增强中…」「上传附件…」等文案。
    // （tool-end 分支是先 setStatus 再 startSendTick，顺序正确，不受影响。）
    // 注意：必须放在 aborted() 早退之前 —— 中止后迟到的 busy 虽然被丢弃，
    // 但停表不能跟着被跳过，否则 sendTick 会挂在已中止的任务上。
    stopSendTick();
    // 中止后、且尚未开始新任务时，忽略迟到的 busy（否则按钮会在停止后跳回停止态）
    if (state === 'busy' && aborted()) return;
    // 任何状态改写都意味着离开「等 AI 开口」的过渡态（含它自己再次进入前的旧值）
    inFrameworkPhase = false;
    statusText.textContent = text;
    // className 整体重写会丢掉 .sr-only，故每次都按「宠物是否存在」重新裁决一次。
    // 不能无脑 add：宠物关闭时状态条必须显形（见 syncStatusVisibility）。
    statusEl.className = 'status' + (state ? ' ' + state : '');
    syncStatusVisibility();
    generating = (state === 'busy');
    if (generating) lastActivityAt = Date.now();
    syncBusyIndicators();
    // 任务结束（就绪且无工具在跑）：自动发送队列下一条
    if (state !== 'busy' && !isBusy()) { try { setTimeout(maybeFlushQueue, 30); } catch (e) { /* ignore */ } }
    // 忙态文案同步到宠物气泡；空闲（就绪）不冒泡，避免废话。
    // 放在最后：不打断「generating 赋值 → maybeFlushQueue」这段既有逻辑的相邻性。
    if (generating) {
      // 状态层：这条状态是「现在在做什么」的权威描述
      petBubble(text, true);
      petMood(moodGroupOf(text));
    } else if (!toolRunningCount) {
      try { if (pet) pet.clearBubble(); } catch (e) { /* ignore */ }
      try { if (api.setPetState) api.setPetState({ state: 'idle', text: '', sticky: true, html: false, hint: '' }); } catch (e) { /* ignore */ }
    }
  }

  /**
   * 框架侧投递（系统提示词 / 工具结果回传 / 看门狗 / 重试 / 压缩摘要等）的反馈。
   * 这些内容属于底层指令，不进对话流；但 AI 页面确实被驱动了，必须在界面上体现——
   * 否则状态停在"就绪"、发送键是箭头，用户会往正在跑的会话里插话。
   * 故：进入运行态、状态栏标注来源、并刷新活动时间（避免静默兜底把长任务误判为结束）。
   */
  var FW_LABELS = {
    'JS汇总': '把工具结果发给 AI', '看门狗': 'AI 没动静，催一下', '重试': '发送失败，自动重试',
    '重试(操作频繁)': '被限流，自动重试', '压缩-摘要': '压缩上下文', 'MCP信息': '读取 MCP 工具清单',
    '技能与代理清单': '读取技能清单', '继续': '自动继续', '系统提示词': '准备系统提示词',
    'JSON工具调用提示': '纠正工具调用格式', 'XML工具调用提示': '纠正工具调用格式',
  };
  // 框架驱动窗口：期间放宽静默兜底（压缩等流程可长时间无事件）。
  // ★ 这不是"保持运行态"的开关 —— 真正的收尾靠 observer 的 task-idle 权威信号，
  //   本窗口只影响兜底判定的容忍度，避免长任务被过早重置。
  var FRAMEWORK_DRIVE_MS = 120000;
  var frameworkDriveUntil = 0;
  // 当前状态栏是否处于「框架投递后、等 AI 开口」的过渡态。
  // 用状态位而非匹配文案前缀：文案会改（技术词 → 人话），字符串匹配一旦失配，
  // onStream 就无法把状态切回「生成中…」，状态栏又会整轮冻在过渡文案上。
  var inFrameworkPhase = false;
  /** 框架侧驱动（系统提示词/工具结果回传/重试等）的说明性气泡，只在不打扰时补 */
  var FW_BUBBLE = {
    // 统一说「人话」：不出现"回传/汇总"这类实现词，用户只关心"现在在干嘛"
    'JS汇总': '把结果发给 AI…', '看门狗': 'AI 太久没动静，催一下',
    '重试': '发失败了，正在重发', '重试(操作频繁)': '太频繁被限流，等会重发',
    '压缩-摘要': '上下文太长，压缩一下', '继续': '接着往下做',
    'MCP信息': '读取 MCP 工具清单', '技能与代理清单': '读取技能清单',
    '系统提示词': '准备一下…', 'JSON工具调用提示': '格式不对，纠正一下',
    'XML工具调用提示': '格式不对，纠正一下',
  };
  /**
   * @param preparing true=框架刚把内容下发给页面，输入框可能还没就绪（不能报"已发送"）
   */
  function onFrameworkSend(tag, preparing) {
    if (aborted()) return; // 用户已主动中止：丢弃迟到的框架指令，防止被旧工具结果重新激活或回显
    var label = FW_LABELS[tag] || tag || '框架指令';
    // 压缩流程启动：标记 pending，待新会话（空历史）到达时显示"已压缩续接"提示
    if (tag === '压缩-摘要') compactPending = Date.now();
    // 框架驱动意味着 AI 页面新一轮工作已开始：认领代次，旧的中止尾巴不再压制状态
    clearAbortSuppression();
    frameworkDriveUntil = Date.now() + FRAMEWORK_DRIVE_MS;
    lastActivityAt = Date.now();
    stopSendTick(); // 框架已把消息投递出去，「结果待发送」窗口结束
    // 准备阶段只说明"正在灌提示词"，等真正的投递回报（bridge onMessageDelivered）才切"已发送"，
    // 否则可出现界面已宣称发出、输入框里却一个字都没有的错觉。
    setStatus(preparing ? ('正在准备…（' + label + '）') : ('已发送，等待 AI 响应…（' + label + '）'), 'busy');
    // 有专属说明就用它，否则沿用「已发送」文案（setStatus 已冒泡）
    petBubble(FW_BUBBLE[tag] || label, true);
    petMood('waiting');
    // 必须放在 setStatus 之后：setStatus 会清这个状态位（任何状态改写都算离开过渡态）
    inFrameworkPhase = true;
    if (!cur && !preparing) {
      // 无助手气泡时补占位（正文随后由流式事件填充），让"正在跑"看得见；准备阶段不建空气泡
      cur = createAssistant();
      cur.pending = true;
      cur.body.innerHTML = '<span class="pending-dots"><i></i><i></i><i></i></span>';
    }
  }

  /**
   * 任务空闲（observer 判定：AI 给出的回复里没有工具调用 = 本轮真的结束）。
   * 这是权威终态信号：收尾状态、清掉框架驱动窗口，不必等兜底超时。
   */
  function onTaskIdle() {
    stopSendTick();
    frameworkDriveUntil = 0;
    lastActivityAt = Date.now();
    if (apiTransportMode) refreshApiSessionList(); // 首轮结束后标题/消息数会变
    flashPet('attention'); // 一轮任务真正结束：宠物给个"完成"表情
    if (toolRunningCount > 0) {
      // 工具计数仍 >0：可能是真在跑，也可能是 tool-end 丢失的残留账目。
      // 无论哪种，本轮"AI 已空闲"的事实必须被记录 —— 调度一次带退避的续跑，
      // 否则计数一旦泄漏，goal 永远等不到下一轮（曾致目标迭代卡在 0）。
      scheduleGoalNudgeRetry();
      return;
    }
    setStatus('就绪', 'ready');
    clearPendingBubble(); // 清掉空的占位气泡（有内容的保留）
    // 必须放在 setStatus 之后：setStatus('就绪') 会清空两层气泡，
    // 先弹会被立刻抹掉（用户反馈过"完成提示一闪就没"）。
    petBubble('这轮做完了', false, 2600);
    petMood('done');
  }

  /**
   * AI 页面的权威生成状态（bridge 每 2 秒心跳 + 变化即时上报）。
   * 这是最终解套手段：无论状态卡住的成因是什么（事件丢失、上报被丢、工具计数泄漏），
   * 只要 AI 页面确实已不再生成、且界面已静默，就收尾。
   * 静默期保护：刚投递消息后的"填充 + 随机延迟"窗口内 bridge 尚未置忙，
   * 此时不能据"未生成"收尾（否则又会出现"网页在跑、界面却停了"）。
   */
  var AI_STATE_QUIET_MS = 6000;
  // 工具运行中的静默容忍：AI 网页已停止生成（generating=false）时，框架侧工具仍可能在跑
  // （bash / 长任务几十秒无事件）。此时不能按 6s 收尾 —— 会误清工具计数、把卡片状态弄乱。
  // 给一个宽上限（10 分钟）仅兜底 tool-end 丢失，正常路径由 tool-end / task-idle 收尾。
  var AI_STATE_QUIET_TOOL_MS = 600000;
  // 「结果待发送」窗口上限：AI 页面在此期间本就不生成（在等拟人化延迟），
  // 不能套用 6s 静默判据（否则默认 6~16s 延迟会被误杀）。
  // 给足 3 次重试 × 16s + 排队余量（~51s），取 120s 兜底；超时说明发送链路确实卡死，强制收尾。
  var SEND_TICK_MAX_MS = 120000;
  // 自动重试等待窗口：AI 页面在此期间本就不生成（在等服务端限流冷却），
  // 不能套用 6s 静默判据，否则倒计时刚开始界面就"就绪"了。
  // 由 bridge 的 retry 引擎经主进程转发（retry-state: pending / exhausted / cancelled / success）。
  var retryUntil = 0;
  // 重试倒计时：AI 页面有独立浮层，纯净模式需自己维护每秒刷新（否则秒数定住不动）
  var retryEndAt = 0;
  var retryTickTimer = null;
  function stopRetryTick() {
    if (retryTickTimer) { clearInterval(retryTickTimer); retryTickTimer = null; }
  }
  function renderRetryTick() {
    var remain = Math.ceil((retryEndAt - Date.now()) / 1000);
    if (remain <= 0) {
      stopRetryTick();
      if (!aborted()) setStatus('正在自动重试…', 'busy');
      return;
    }
    if (aborted()) { stopRetryTick(); return; }
    // 轻量刷新：只改状态条文案与宠物气泡，不重走 setStatus。
    // 走 setStatus 会每秒重置 lastActivityAt / 重写 className / 触发 syncBusyIndicators
    // 与一次多余的 setPetState IPC —— 白白让静默兜底永久失效且增加无谓开销。
    if (statusText) statusText.textContent = '请求失败，' + remain + ' 秒后自动重试...';
    petBubble('请求失败 ' + petSec(remain) + ' 后重试', true, 0, true);
  }
  function startRetryTick(totalMs) {
    stopRetryTick();
    retryEndAt = Date.now() + totalMs;
    // 进入忙态只做一次（文案与 AI 页面倒计时浮层完全一致）
    var total = Math.ceil(totalMs / 1000);
    setStatus('请求失败，' + total + ' 秒后自动重试...', 'busy');
    retryTickTimer = setInterval(renderRetryTick, 1000);
  }
  function onRetryState(state, delayMs, extra) {
    if (state === 'pending') {
      var d = Number(delayMs);
      if (!Number.isFinite(d) || d <= 0) d = 120000;
      // 冷却倒计时 + 拟人化延迟(6~16s) + AI 起跑余量。到期仍无任何真实事件 = 发送链路卡死，
      // 交由下方静默判据兜底收尾（不允许无限期挂在运行态）。
      retryUntil = Date.now() + d + 120000;
      lastActivityAt = Date.now();
      if (!aborted()) {
        // 每秒刷新倒计时（文案与 AI 页面浮层一致：请求失败，N 秒后自动重试）
        startRetryTick(d);
      }
      return;
    }
    retryUntil = 0;
    stopRetryTick();
    if (state === 'exhausted') {
      // 达上限：AI 页面不会再有任何终态事件（没有回复、没有工具、没有 task-idle），
      // 必须立即收尾，否则界面永久卡在运行中，只能手动点停止解套。
      // 文案与 AI 页面 toast 对齐（区分限流/普通，带次数）：
      //   retry.ts  '操作频繁重试已达上限（N 次），停止自动重试'
      //             '自动重试已达上限（N 次），停止自动重试'
      stopSendTick();
      toolRunningCount = 0;
      frameworkDriveUntil = 0;
      setStatus('重试已达上限', 'ready');
      var exCount = Number(extra && extra.count);
      var exText = (extra && extra.is429 ? '操作频繁重试已达上限' : '自动重试已达上限')
        + (Number.isFinite(exCount) && exCount > 0 ? '（' + exCount + ' 次）' : '')
        + '，停止自动重试';
      petBubble(exText, false, 4200);
      flashPet('error');
      clearPendingBubble();
      return;
    }
    if (state === 'cancelled') {
      // 取消（用户点取消 / 会话已切换 / 输入框有内容）：本轮不会再重试，
      // AI 页面也已停止生成 → 不会再有 task-idle / ai-state(false) 等终态事件。
      // 必须立即收尾，否则界面永久卡在「请求失败，N 秒后自动重试」的忙态，
      // 只能等 60s 静默兜底才解套。
      // 文案与 AI 页面的 toast（retry.ts 的 '已取消自动重试'）对齐。
      stopSendTick();
      toolRunningCount = 0;
      frameworkDriveUntil = 0;
      setStatus('已取消自动重试', 'ready');
      petBubble('已取消自动重试', false, 2600);
      clearPendingBubble();
      return;
    }
    // success：不改运行态，交还给真实事件（AI 会开始生成）
    lastActivityAt = Date.now();
  }
  function onAiState(generating) {
    aiPageGenerating = !!generating;
    if (generating) {
      // AI 真开始生成 = 「结果待发送」窗口结束（消息已送达并被消费）
      stopSendTick();
      // 反向：AI 页面在工作而界面没显示 → 补上运行态（无竞态风险）
      lastActivityAt = Date.now();
      // 兜底补运行态：模型在响应但界面未反映 → 思考中（出字后 onStream 接管切输出中）
      if (!isBusy() && !aborted()) setStatus('模型思考中…', 'busy');
      return;
    }
    if (!isBusy()) return;
    // 「结果待发送」窗口内 AI 页面本就不生成（在等 6~16s 拟人化延迟），
    // 不能被"未生成"判据收尾 —— 否则默认延迟下状态只闪几秒就变「就绪」。
    // 用 sendTick 自身上限兜底：超过 SEND_TICK_MAX_MS 仍无进展 = 发送链路卡死，强制收尾。
    if (sendTickTimer) {
      if (Date.now() - sendStartAt <= SEND_TICK_MAX_MS) {
        lastActivityAt = Date.now(); // 持续续命，让下面的静默判据不误杀
        return;
      }
      stopSendTick();
    }
    // 自动重试等待窗口内：AI 页面本就不生成，不能据"未生成"收尾
    if (retryUntil > Date.now()) { lastActivityAt = Date.now(); return; }
    var quietMs = toolRunningCount > 0 ? AI_STATE_QUIET_TOOL_MS : AI_STATE_QUIET_MS;
    if (Date.now() - lastActivityAt <= quietMs) return;
    stopSendTick();
    toolRunningCount = 0; // 权威判定已停止：陈旧工具计数一并清掉（防 tool-end 丢失卡死）
    frameworkDriveUntil = 0;
    setStatus('就绪', 'ready');
    clearPendingBubble();
  }

  // 兜底：长时间无事件时的处置（避免按钮永久卡在"停止"）。
  // 正常收尾由 task-idle 负责；此处只兜住"事件丢失/页面异常"的情况。
  // - 工具执行中不算静默（bash / 长任务可能几十秒无事件）。
  // - 框架驱动窗口内更宽容（压缩/摘要等流程可长时间无事件），但**不是永久豁免**。
  // - 超出容忍上限即重置，避免"网页早答完了、界面还以为在跑"的反向症状。
  setInterval(function () {
    // 工具计数泄漏兜底：tool-end 丢失（页面导航 / 异常中断）会让"工具运行中"永久卡住，
    // 连 task-idle 都会因它提前返回。工具确实可能跑很久，故给一个宽上限；
    // 超过即视为陈旧账目，清零复位（用户不必知道要按停止键才能解套）。
    if (toolRunningCount > 0) {
      // 与 onAiState 共用同一阈值（工具相关的最长静默容忍）
      if (Date.now() - lastActivityAt > AI_STATE_QUIET_TOOL_MS) {
        stopSendTick();
        toolRunningCount = 0;
        frameworkDriveUntil = 0;
        setStatus('就绪', 'ready');
        clearPendingBubble();
      }
      return;
    }
    if (!generating) return;
    // 自动重试等待窗口内：AI 页面本就不生成（在等服务端限流冷却），不能据静默收尾。
    // 正常由 onAiState 每 2s 心跳续命，这里兜住"心跳本身中断"的极端情形。
    if (retryUntil > Date.now()) return;
    // sendTick 活跃时：onAiState 每 2s 刷新 lastActivityAt，idle 始终很小，
    // 本兜底不会误杀（sendTick 自身有 SEND_TICK_MAX_MS 上限）。
    var idle = Date.now() - lastActivityAt;
    var limit = Date.now() < frameworkDriveUntil ? 120000 : 60000;
    if (idle <= limit) return;
    stopSendTick();
    frameworkDriveUntil = 0;
    setStatus('就绪', 'ready');
    clearPendingBubble();
  }, 1500);

  function updateSendButton() {
    if (isBusy()) {
      sendBtn.classList.add('stop');
      sendBtn.title = '中止（停止生成 / 工具执行）';
      sendBtn.innerHTML = '<svg viewBox="0 0 16 16" fill="currentColor"><rect x="4" y="4" width="8" height="8" rx="1.5"/></svg>';
    } else {
      sendBtn.classList.remove('stop');
      sendBtn.title = '发送';
      sendBtn.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3M8 3l-4 4M8 3l4 4"/></svg>';
    }
  }

  // 思考体只能复用一个文本节点：textContent 全量重写会销毁节点，浏览器会把内部
  // scrollTop 归零，随后的 scroll 事件被误判成"用户上翻"，贴底跟随从此失效。
  function ensureThinkTextNode(thinkBody) {
    if (!thinkBody) return null;
    var node = thinkBody.__ckThinkTextNode;
    if (node && node.parentNode === thinkBody) return node;
    thinkBody.textContent = '';
    node = document.createTextNode('');
    thinkBody.appendChild(node);
    thinkBody.__ckThinkTextNode = node;
    return node;
  }

  function setThinkText(thinkBody, text) {
    var node = ensureThinkTextNode(thinkBody);
    if (node && node.data !== text) node.data = text;
  }

  /**
   * 把思考体内部滚到最新一行。
   * 展开有 320ms max-height 过渡，clientHeight 是渐变的：只在开头写一次 scrollTop
   * 会停在过渡中途，必须在过渡期跨帧复测；用户主动上翻（thinkFollow=false）则停手。
   */
  function scrollThinkToLatest(target, ms) {
    var body = target && target.thinkBody;
    if (!body) return;
    function pin() {
      if (target.thinkFollow === false) return;
      if (!body.isConnected || body.clientHeight <= 0) return;
      body.scrollTop = body.scrollHeight;
    }
    pin();
    requestAnimationFrame(function () {
      pin();
      requestAnimationFrame(pin);
    });
    if (body.__ckThinkPinTimer) clearTimeout(body.__ckThinkPinTimer);
    body.__ckThinkPinTimer = setTimeout(function () {
      body.__ckThinkPinTimer = null;
      pin();
    }, Math.max(80, (ms || 320) + 60));
  }

  function createAssistant() {
    clearEmpty();
    var d = document.createElement('div');
    d.className = 'msg assistant';
    d.innerHTML =
      '<div class="prefix">' + PREFIX_SVG + 'Cuckoo</div>' +
      '<div class="think" style="display:none">' +
        '<div class="think-head"><svg class="caret" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg><span class="think-label">思考中…</span></div>' +
        '<div class="think-body"></div>' +
      '</div>' +
      '<div class="body" style="display:none"></div>';
    attachAssistantActions(d, function () { return plainBodyText(d); });
    stream.appendChild(d);
    var thinkEl = d.querySelector('.think');
    var thinkBody = d.querySelector('.think-body');
    var ret = { el: d, thinkEl: thinkEl, thinkBody: thinkBody, thinkLabel: d.querySelector('.think-label'), body: d.querySelector('.body') };
    // 思考体流式追加贴底跟随：展开态 .think-body 是 max-height:320px 的内部滚动容器。
    // 文本内容用同一个 Text 节点更新，既不重置 scrollTop，也不会误触"用户上翻"判据。
    ret.thinkFollow = true;
    ret.thinkLastTop = thinkBody.scrollTop;
    ensureThinkTextNode(thinkBody);
    thinkBody.addEventListener('scroll', function () {
      // 折叠态 max-height=0 可能把 scrollTop clamp 到 0；这不是用户操作，不能关掉跟随。
      if (!ret.thinkEl.classList.contains('open')) { ret.thinkLastTop = thinkBody.scrollTop; return; }
      var top = thinkBody.scrollTop;
      if (top < ret.thinkLastTop - 1) ret.thinkFollow = false;
      else if (top + thinkBody.clientHeight >= thinkBody.scrollHeight - 4) ret.thinkFollow = true;
      ret.thinkLastTop = top;
    });
    thinkEl.querySelector('.think-head').addEventListener('click', function () {
      var opening = !thinkEl.classList.contains('open');
      toggleDetail(thinkEl, 'open', 320);
      if (opening) {
        // 展开后默认看最新思考；用户随后手动上翻会由 scroll 判据停掉跟随。
        ret.thinkFollow = true;
        scrollThinkToLatest(ret, 320);
      }
    });
    return ret;
  }

  // 去重：已完成的回复文本（防止 finished 流事件重复触发导致重复气泡）
  var lastDoneText = '';
  // 去重：已写入历史的最新 assistant 文本
  var lastPushedAssistant = '';
  // ===== 流式正文渲染：节流全量 markdown =====
  // onStream 每帧带「全量正文」。两种极端都不好：
  //   - 逐帧全量 renderMarkdown（marked+KaTeX）+ innerHTML 重建：长回复 O(n²)，
  //     且每帧强制 reflow（旧版 rAF 合并 = 60fps，长回复收尾巨卡）。
  //   - 纯文本增量 append（v0.8.89）：流式期间无格式，收尾才"唰"地变格式，观感差。
  // 折中：节流 ~80ms 做一次全量 markdown 渲染 —— 流式期间始终带格式、肉眼流畅（~12fps），
  // 渲染次数较 60fps 降约 5 倍，长回复不卡。finished 帧绕过节流立即全量渲染（去掉光标）。
  // 会话切换 / resetConversation：调用 resetStreamRender 复位节流状态 + 清光标 DOM。
  var _streamCursorEl = null;      // 流式光标节点（每次渲染后重建，保持在末尾）
  var _streamRenderTimer = null;   // 节流定时器
  var _streamRenderBody = null;    // 待渲染的 body
  var _streamRenderText = '';      // 待渲染的全量正文
  var _streamLastRenderAt = 0;     // 上次渲染时间戳（节流基准）
  var STREAM_RENDER_INTERVAL = 80; // 节流间隔（ms）

  function resetStreamRender() {
    _streamRenderBody = null;
    _streamRenderText = '';
    if (_streamRenderTimer) { clearTimeout(_streamRenderTimer); _streamRenderTimer = null; }
    // 若光标仍在 DOM（如 finished 只覆盖 cur.body 未触及 thinkBody），必须移除，
    // 否则会残留在 thinkBody 里（用户展开思考会看到闪烁光标）
    if (_streamCursorEl && _streamCursorEl.parentNode) {
      try { _streamCursorEl.parentNode.removeChild(_streamCursorEl); } catch (_) {}
    }
    _streamCursorEl = null;
  }

  /** 立即把全量正文渲染为 markdown + 光标（节流到点或 finished 时调用） */
  function _doStreamRender() {
    _streamRenderTimer = null;
    _streamLastRenderAt = Date.now();
    var body = _streamRenderBody, text = _streamRenderText;
    if (body && body.isConnected && cur && cur.body === body) {
      body.innerHTML = renderMarkdown(text);
      removeEmptyPres(body); // 流式渲染期间防残留空 pre
      var c = document.createElement('span');
      c.className = 'streaming-cursor';
      _streamCursorEl = c;
      try { body.appendChild(c); } catch (_) {}
    }
    scrollBottom(false);
  }

  /** 节流：~80ms 渲染一次；首帧（距上次已超间隔）立即渲染，避免开头延迟 */
  function scheduleStreamRender(body, text) {
    _streamRenderBody = body;
    _streamRenderText = text;
    if (_streamRenderTimer) return; // 本周期已排，等它到点用最新文本渲染
    var since = Date.now() - _streamLastRenderAt;
    if (since >= STREAM_RENDER_INTERVAL) { _doStreamRender(); return; }
    _streamRenderTimer = setTimeout(_doStreamRender, STREAM_RENDER_INTERVAL - since);
  }

  // 兼容旧 API（保留函数名，避免其它地方引用报错）
  function cancelStreamRender() { resetStreamRender(); }

  // 流式更新：think/text 均为全量快照
  function onStream(think, text, finished) {
    if (aborted()) return; // 任务已中止：丢弃迟到的流式帧，防止任务结果残留在界面或回显
    if (!think && !text) {
      if (!finished) return;   // 空心跳，忽略
      if (!cur) return;        // 纯工具回合（正文被 stripToolBlocks 清空）：无活跃气泡 → 不创建空气泡，
                               //   否则 finished 帧会建出空白气泡，要等工具执行完 onAssistantDone 才清（期间残留）
    }
    // 重复的完成事件：文本与最近一次已完成的一致 → 忽略
    if (finished && text && text.trim() === lastDoneText) return;
    lastActivityAt = Date.now();
    // 有实际输出 = AI 页面正在工作。框架自动发送的轮次（工具结果回传/看门狗/压缩等）
    // 由 onFrameworkSend 置忙；这里兜住"未收到投递事件但确实在出字"的情况。
    // finished 帧不置忙：收尾交给 onAssistantDone（否则会在结束瞬间又点亮运行态）。
    if (!finished && (text || think)) {
      // AI 真的出字了 = 框架投递的那一轮已被消费。区分「模型思考中」与「模型输出中」：
      // 只有思考流时显示思考中；正文开始产出后显示输出中，避免整轮都笼统写“生成中”。
      var streamPhaseText = text ? '模型输出中…' : '模型思考中…';
      if (statusText.textContent !== streamPhaseText) setStatus(streamPhaseText, 'busy');
    }
    if (!cur) cur = createAssistant();
    if (cur.pending && (think || text)) {
      cur.pending = false;
      // 清掉占位三点（think-only 场景 textContent 不覆盖它，必须显式移除）
      try {
        var pd = cur.body.querySelector('.pending-dots');
        if (pd && pd.parentNode) pd.parentNode.removeChild(pd);
      } catch (_) {}
    }
    if (think) {
      cur.thinkEl.style.display = '';
      // 用复用的 Text 节点更新，避免 textContent 重建节点把内部 scrollTop 归零。
      setThinkText(cur.thinkBody, think);
      // 贴底跟随：思考体展开时是内部 320px 滚动容器，文本变长后把内部滚动钉到底部；
      // 用户主动上翻查旧思考（thinkFollow=false）则不打扰。
      if (cur.thinkFollow && cur.thinkEl.classList.contains('open')) {
        cur.thinkBody.scrollTop = cur.thinkBody.scrollHeight;
      }
      cur.thinkLabel.textContent = text ? '已思考 (' + countThinkChars(think) + ' 字)' : '思考中…';
      // 正文尚未出现时，自动展开思考；正文出现后自动折叠
      if (!text) {
        if (!cur.thinkEl.classList.contains('open')) {
          cur.thinkEl.classList.add('open');
          cur.thinkFollow = true;
          scrollThinkToLatest(cur, 320);
        }
      } else if (cur.thinkEl.classList.contains('open') && !cur.userToggled) toggleDetail(cur.thinkEl, 'open', 320);
    }
    if (text) {
      if (finished) {
        // 收尾帧：绕过节流立即全量渲染（去掉光标），保证结束无延迟
        resetStreamRender();
        var tTrim = text.trim();
        if (tTrim) {
          cur.body.style.display = '';
          cur.body.innerHTML = renderMarkdown(text);
          removeEmptyPres(cur.body);
          // 标记已渲染：供 onAssistantDone 的去重分支识别（否则同一条回复会被
          // 全量 renderMarkdown 渲染第二次 = KaTeX+marked+DOM重建 ×2，长回复收尾卡顿主因）
          lastDoneText = tTrim;
        } else {
          // 收尾帧正文为空白（如仅输出工具块被剥离）→ 清空可能渲染出的空 pre/code 占位，
          // 避免界面残留无效空白块
          cur.body.innerHTML = '';
        }
      } else {
        // 流式帧：节流全量 markdown 渲染（始终带格式）
        if (text.trim()) {
          cur.body.style.display = '';
          scheduleStreamRender(cur.body, text);
        } else {
          // 流式帧正文为空白 → 不渲染，直接隐藏 body 容器，避免空白的代码框/占位块闪现
          cur.body.innerHTML = '';
          cur.body.style.display = 'none';
          resetStreamRender();
        }
      }
    }
    scrollBottom(false); // 跟随但不打扰往上翻看
    // 注意：finished 时不置空 cur，交给 onAssistantDone 收尾（否则会重复渲染一条）
  }

  function onAssistantDone(text, hasTool) {
    // 回复完成：若有工具仍在执行，任务并未结束 —— 状态与按钮都保持"运行中"
    // hasTool：本回合回复里含工具调用块（由 bridge 判定后透传）。此时 observer 尚未发出
    // tool-start（它在本回调之后才执行工具），toolRunningCount 仍是 0 ——
    // 若不看这个标记，状态栏会先闪一下「就绪」再变「工具运行中…」，看着像任务已结束。
    if (toolRunningCount > 0) setStatus('工具执行中…', 'busy');
    else if (hasTool) setStatus('工具执行中…', 'busy');
    else setStatus('就绪', 'ready');
    var t = (text || '').trim();
    // 去重：与上一条已完成一致则忽略（防 finished 流 + assistant-done 双触发）
    if (t && t === lastDoneText) { clearPendingBubble(); resetStreamRender(); return; }
    if (t) lastDoneText = t;
    if (cur) {
      if (t) {
        cur.body.style.display = '';
        cur.body.innerHTML = renderMarkdown(t);
        removeEmptyPres(cur.body);
      } else {
        // 纯思考/工具回合：收尾思考块（"思考中…" → "已思考 (N 字)"），
        // 并清掉残留三点（有思考则保留气泡，无内容则整块移除）
        try {
          var tl = cur.thinkBody ? cur.thinkBody.textContent : '';
          if (tl && cur.thinkLabel) cur.thinkLabel.textContent = '已思考 (' + countThinkChars(tl) + ' 字)';
        } catch (e) { /* ignore */ }
        // 纯思考/工具回合：清理可能残留的空 body 占位
        if (cur.body) cur.body.innerHTML = '';
        clearPendingBubble();
      }
      // 跨轮复位：finished 帧之外的终态路径（assistant-done / tool 收尾）也走这里，
      // 若不复位，下一轮新气泡会用旧标记算 delta，存在前缀巧合下丢字/串字的隐性风险
      resetStreamRender();
      cur = null;
      scrollBottom(false);
      return;
    }
    resetStreamRender();
    if (!t) return;
    clearEmpty();
    var d = document.createElement('div');
    d.className = 'msg assistant';
    d.innerHTML = '<div class="prefix">' + PREFIX_SVG + 'Cuckoo</div><div class="body">' + renderMarkdown(t) + '</div>';
    removeEmptyPres(d);
    attachCopy(d, function () { return t; });
    stream.appendChild(d);
    scrollBottom();
  }

  // 从工具代码提取工具名 + 首个字符串参数（用于卡片标题，不显示原始代码）
  function parseToolCall(code) {
    var s = String(code || '');
    var KNOWN = ['readLines', 'read', 'write', 'edit', 'glob', 'grep', 'todoWrite', 'bash', 'pwsh', 'deleteFile', 'webFetch', 'mysql', 'mcpCall', 'mcpListServers', 'mcpGetTools', 'openBrowserWindow', 'injectJS', 'attachFile', 'runAgent', 'runAgents', 'goalDone', 'nameConversation', 'remember', 'forgetMemory', 'createSnapshot', 'listSnapshots', 'restoreSnapshot'];
    var name = '';
    var m = /await\s+([a-zA-Z][a-zA-Z0-9_]*)\s*\(/.exec(s);
    if (m) name = m[1];
    if (!name) { for (var i = 0; i < KNOWN.length; i++) { if (s.indexOf(KNOWN[i] + '(') >= 0) { name = KNOWN[i]; break; } } }
    if (!name) name = 'tool';
    var arg = '';
    try {
      var re = new RegExp(name + '\\s*\\(\\s*([\'"\`])([\\s\\S]*?)\\1');
      var am = re.exec(s);
      if (am) arg = am[2];
    } catch (e) { /* ignore */ }
    if (arg.length > 60) arg = arg.slice(0, 60) + '…';
    // 子代理：第一个字符串参数是 agentName
    var agentName = '';
    if (name === 'runAgent' || name === 'runAgents') {
      try {
        var ar = new RegExp(name + '\\s*\\(\\s*([\'"\`])([^\'"\`]+)\\1');
        var a = ar.exec(s);
        if (a) agentName = a[2];
      } catch (e) { /* ignore */ }
    }
    return { name: name, arg: arg, agentName: agentName, isAgent: name === 'runAgent' || name === 'runAgents' };
  }

  function addToolStart(code, animate) {
    clearEmpty();
    var id = 'tool-' + (++toolSeq);
    // 历史恢复批量渲染时不播入场动画（几十张卡全闪很难看）；实时工具调用才播"折叠→展开"
    var openNow = animate === false ? ' open' : '';
    var tc = parseToolCall(code);
    var wrap = document.createElement('div');
    wrap.className = 'tool';

    if (tc.isAgent) {
      // 子代理：专用卡片，等待主进程 subagents 事件绑定 windowId
      wrap.innerHTML =
        '<div class="tool-card tool-card-subagent' + openNow + '" id="' + id + '" data-agent-pending="1" data-tool-code="' + esc(code) + '">' +
          '<div class="tool-head">' +
            '<span class="tool-icon" data-cat="agent">' + toolIcon(tc.name) + '</span>' +
            '<span class="tool-name">' + esc(tc.agentName || tc.name) + '</span>' +
            '<span class="tool-arg tool-agent-task">' + esc(tc.arg) + '</span>' +
            '<span class="tool-badge run tool-agent-badge">运行中</span>' +
            '<span class="tool-agent-remaining"></span>' +
            '<button class="tool-stop-btn" type="button" title="停止该子代理" style="display:none">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>' +
            '</button>' +
            '<span class="tool-caret"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg></span>' +
          '</div>' +
          '<div class="tool-body">' +
            '<div class="tool-sec tool-agent-live-sec" style="display:none">' +
              '<div class="tool-sec-label tool-agent-live-label">Live</div>' +
              '<pre class="tool-pre tool-agent-preview"></pre>' +
            '</div>' +
            '<div class="tool-sec"><div class="tool-sec-label">Code</div><pre class="tool-pre">' + esc(code) + '</pre></div>' +
            '<div class="tool-sec out-sec" style="display:none"><div class="tool-sec-label">Result</div><pre class="tool-pre out-pre"></pre></div>' +
          '</div>' +
        '</div>';
      stream.appendChild(wrap);
      var stopBtn = wrap.querySelector('.tool-stop-btn');
      // 展开/折叠由 #stream 上的统一委托处理（见下方「工具卡片展开/折叠」），
      // 这里只绑停止按钮：逐卡绑定 click 在历史恢复/动态补卡时容易漏，点击就没反应。
      stopBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var card = wrap.querySelector('.tool-card');
        var wid = parseInt(card.getAttribute('data-subagent-id'), 10);
        if (!Number.isFinite(wid)) return;
        try {
          if (window.harnessAPI && typeof window.harnessAPI.cancelSubagent === 'function') {
            window.harnessAPI.cancelSubagent(wid).then(function () {
              stopBtn.disabled = true;
              stopBtn.style.display = 'none';
            }).catch(function () { /* ignore */ });
          }
        } catch (err) { /* ignore */ }
      });
      // 进入待绑定队列（可能出现多个并发）
      pendingAgentCards.push(wrap.querySelector('.tool-card'));
      scrollBottom(false);
      if (animate !== false) {
        try { playToolEnter(wrap.querySelector('.tool-card')); } catch (_) {}
      }
      return id;
    }

    wrap.innerHTML =
      '<div class="tool-card' + openNow + '" id="' + id + '" data-tool-code="' + esc(code) + '">' +
        '<div class="tool-head">' +
          '<span class="tool-icon" data-cat="' + toolCat(tc.name) + '">' + toolIcon(tc.name) + '</span>' +
          '<span class="tool-name">' + esc(tc.name) + '</span>' +
          '<span class="tool-arg">' + esc(tc.arg) + '</span>' +
          '<span class="tool-badge run">运行中</span>' +
          '<span class="tool-caret"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg></span>' +
        '</div>' +
        '<div class="tool-body">' +
          '<div class="tool-sec"><div class="tool-sec-label">Code</div><pre class="tool-pre">' + esc(code) + '</pre></div>' +
          '<div class="tool-sec out-sec" style="display:none"><div class="tool-sec-label">Result</div><pre class="tool-pre out-pre"></pre></div>' +
        '</div>' +
      '</div>';
    stream.appendChild(wrap);
    // 展开/折叠交给 #stream 上的统一委托（见「工具卡片展开/折叠」）
    scrollBottom(false);
    if (animate !== false) {
      try { playToolEnter(wrap.querySelector('.tool-card')); } catch (_) {}
    }
    return id;
  }

  // ===== 工具卡片展开/折叠（事件委托）=====
  // 逐卡 addEventListener 有个致命弱点：卡片一旦被重建（历史恢复、动态补卡、
  // 重新渲染）就会丢监听，表现为"任务完成后点卡片没反应"。
  // 统一委托到 #stream，任何时期创建的卡片都必然有响应。
  function closestIn(node, sel) {
    // 部分 WebView 对 SVG 元素调用 closest 会抛错，这里手工上溯
    while (node && node !== stream) {
      if (node.nodeType === 1 && node.matches && node.matches(sel)) return node;
      node = node.parentNode;
    }
    return null;
  }
  // 选区快照只在 mousedown 时取一次。原因：`.tool-head` 是 user-select:none，
  // 点它不会清掉别处的旧选区，用"当前还有没有选区"作守卫会让后续点击全被吞掉。
  var cardSelAtDown = null;
  stream.addEventListener('mousedown', function (e) {
    var card = closestIn(e.target, '.tool-card');
    cardSelAtDown = null;
    if (!card) return;
    var sel = window.getSelection();
    if (sel && sel.toString().length > 0 && sel.containsNode && sel.containsNode(card, true)) {
      cardSelAtDown = card; // 用户正在卡片内选文字 → 这次点击不折叠
    }
  });
  stream.addEventListener('click', function (e) {
    if (closestIn(e.target, '.tool-stop-btn')) return;
    var card = closestIn(e.target, '.tool-card');
    if (!card) return;
    var isAgentCard = card.classList.contains('tool-card-subagent');
    // 普通工具卡沿用"点标题行折叠"的旧交互；子代理卡整卡可点
    if (!isAgentCard && !closestIn(e.target, '.tool-head')) return;
    if (cardSelAtDown === card) { cardSelAtDown = null; return; }
    cardSelAtDown = null;
    // 拖选文字后松手也会触发 click：选区落在本卡片内时视为"在选字"，不折叠。
    // 选区在别处（旧选区）不算，避免把点击吞掉。
    var selNow = window.getSelection();
    if (selNow && selNow.toString().length > 0 && selNow.containsNode && selNow.containsNode(card, true)) return;
    // 用户手动点过这张卡后，tool-end 不再自动折叠，尊重用户展开阅读的选择。
    card.__ckUserToggled = true;
    if (card.__ckAutoCollapseTimer) {
      clearTimeout(card.__ckAutoCollapseTimer);
      card.__ckAutoCollapseTimer = null;
    }
    toggleDetail(card, 'open', 320);
  });

  function addToolEnd(success, output, error, code) {
    // 匹配策略（按优先级）：
    // 1) 按 code 精确匹配且仍处于 run 状态 → 解决多代码块时 LIFO 错配
    // 2) 退化为「最后一个 run 卡」（兼容 code 缺失/不匹配的旧路径）
    var all = stream.querySelectorAll('.tool-card');
    var target = null;
    if (code) {
      var wanted = String(code);
      for (var j = 0; j < all.length; j++) {
        if (all[j].hasAttribute('data-agent-dynamic')) continue;
        if (all[j].getAttribute('data-tool-code') !== wanted) continue;
        var bj = all[j].querySelector('.tool-badge');
        if (bj && bj.classList.contains('run')) { target = all[j]; break; }
      }
    }
    if (!target) {
      for (var i = all.length - 1; i >= 0; i--) {
        // 跳过动态卡：它们由 applySubagents 的「已消失」分支兜底标记完成，
        // tool-end 对应的是原始 addToolStart 创建的那张卡
        if (all[i].hasAttribute('data-agent-dynamic')) continue;
        var b = all[i].querySelector('.tool-badge');
        if (b && b.classList.contains('run')) { target = all[i]; break; }
      }
    }
    if (!target) return;
    // 子代理卡片：从 pending 队列剔除（避免后续错误绑定）
    if (target.classList.contains('tool-card-subagent')) {
      var idx = pendingAgentCards.indexOf(target);
      if (idx >= 0) pendingAgentCards.splice(idx, 1);
      var boundWid = target.getAttribute('data-subagent-id');
      if (boundWid) { try { delete agentCardByWindow[parseInt(boundWid, 10)]; } catch (e) { /* ignore */ } }
      target.setAttribute('data-agent-done', '1');
      var rEl = target.querySelector('.tool-agent-remaining'); if (rEl) rEl.textContent = '';
      var sb = target.querySelector('.tool-stop-btn'); if (sb) sb.style.display = 'none';
      var ls = target.querySelector('.tool-agent-live-sec'); if (ls) ls.style.display = 'none';
    }
    var badge = target.querySelector('.tool-badge');
    badge.className = 'tool-badge ' + (success ? 'ok' : 'err');
    badge.textContent = success ? '完成' : '失败';
    var outSec = target.querySelector('.out-sec');
    var outPre = target.querySelector('.out-pre');
    if (outSec && outPre) {
      outSec.style.display = '';
      outPre.textContent = success ? (output || '(无输出)') : (error || '未知错误');
      if (!success) outPre.classList.add('err');
    }
    // 执行完成后自动折叠，但给用户 500ms 看结果；折叠动画 320ms。
    // 用户手动点过卡片时，不再自动抢视口。
    if (target.classList.contains('open') && !target.__ckUserToggled) {
      if (target.__ckAutoCollapseTimer) clearTimeout(target.__ckAutoCollapseTimer);
      target.__ckAutoCollapseTimer = setTimeout(function () {
        target.__ckAutoCollapseTimer = null;
        if (!target.isConnected || target.__ckUserToggled) return;
        if (target.classList.contains('open')) toggleDetail(target, 'open', 320);
      }, 500);
    }
  }

  // ===== 子代理卡片 ↔ windowId 绑定 =====
  // 每张 runAgent 卡片创建时入队；收到 subagents 列表时按出现顺序分配。
  var pendingAgentCards = [];     // 待绑定 windowId 的卡片
  var agentCardByWindow = {};     // windowId -> 卡片 DOM
  var AGENT_TIMEOUT_DEFAULT = 600000;

  function fmtAgentSec(sec) {
    if (sec < 0) sec = 0;
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  /** 更新单张子代理卡片的可见状态 */
  function updateAgentCard(card, s) {
    if (!card || !s) return;
    var badge = card.querySelector('.tool-agent-badge');
    var remainEl = card.querySelector('.tool-agent-remaining');
    var liveSec = card.querySelector('.tool-agent-live-sec');
    var livePre = card.querySelector('.tool-agent-preview');
    var liveLabel = card.querySelector('.tool-agent-live-label');
    var stopBtn = card.querySelector('.tool-stop-btn');
    var taskEl = card.querySelector('.tool-agent-task');
    if (taskEl && s.task) taskEl.textContent = String(s.task).slice(0, 80);

    var elapsed = Math.max(0, Math.round((Date.now() - (s.startedAt || Date.now())) / 1000));
    var tmo = s.timeoutMs || AGENT_TIMEOUT_DEFAULT;
    var remain = Math.max(0, Math.round((tmo - (Date.now() - (s.startedAt || Date.now()))) / 1000));

    var isRunning = s.status === 'starting' || s.status === 'running';
    var isDynamic = card.hasAttribute('data-agent-dynamic');
    if (badge) {
      if (isRunning) {
        badge.className = 'tool-badge run tool-agent-badge';
        badge.textContent = s.turn ? ('第 ' + s.turn + ' 轮') : '启动中';
      } else if (isDynamic) {
        // 动态卡（runAgents 拆出的子卡）：没有对应 tool-end，直接标最终态
        if (s.status === 'error') {
          badge.className = 'tool-badge err tool-agent-badge';
          badge.textContent = '失败';
        } else {
          badge.className = 'tool-badge ok tool-agent-badge';
          badge.textContent = '完成';
        }
      } else {
        // 普通 agent 卡：子代理已结束但 tool-end 尚未到 → 保留 run class，
        // 让 addToolEnd 仍能通过 .tool-badge.run 定位到这张卡并填充 Result。
        // 文字先显示「收尾中」，tool-end 到达后会覆盖为最终成功/失败。
        badge.className = 'tool-badge run tool-agent-badge';
        badge.textContent = '收尾中';
      }
    }
    if (remainEl) {
      remainEl.textContent = isRunning ? ('剩余 ' + fmtAgentSec(remain)) : (elapsed + 's');
    }
    if (stopBtn) {
      stopBtn.style.display = isRunning ? '' : 'none';
    }
    if (liveSec && livePre) {
      var preview = s.preview || '';
      if (isRunning && preview) {
        var isScrolledToBottom = livePre.scrollHeight - livePre.scrollTop - livePre.clientHeight < 40;
        liveSec.style.display = '';
        if (livePre.textContent !== preview) {
          livePre.textContent = preview;
          // 如果用户看的是底部，就自动跟随滚动；如果翻看历史，就不强制拉回
          if (isScrolledToBottom) {
            livePre.scrollTop = livePre.scrollHeight;
          }
        }
        if (liveLabel) liveLabel.textContent = 'Live · ' + elapsed + 's' + (s.turn ? ' · 第 ' + s.turn + ' 轮' : '');
      } else if (!isRunning) {
        liveSec.style.display = 'none';
      }
    }
    // 卡片不再是 pending
    if (card.hasAttribute('data-agent-pending') && card.hasAttribute('data-subagent-id')) {
      card.removeAttribute('data-agent-pending');
    }
  }

  /** 为 runAgents 批次里额外的子代理动态创建卡片（前 N 个 pending 卡用尽时） */
  function createDynamicAgentCard(agent) {
    var id = 'tool-agent-' + (++toolSeq);
    var wrap = document.createElement('div');
    wrap.className = 'tool';
    wrap.innerHTML =
      '<div class="tool-card tool-card-subagent open" id="' + id + '" data-agent-dynamic="1">' +
        '<div class="tool-head">' +
          '<span class="tool-icon" data-cat="agent">' + toolIcon('runAgent') + '</span>' +
          '<span class="tool-name">' + esc(agent.agentName || 'runAgent') + '</span>' +
          '<span class="tool-arg tool-agent-task">' + esc(String(agent.task || '')) + '</span>' +
          '<span class="tool-badge run tool-agent-badge">启动中</span>' +
          '<span class="tool-agent-remaining"></span>' +
          '<button class="tool-stop-btn" type="button" title="停止该子代理">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>' +
          '</button>' +
          '<span class="tool-caret"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg></span>' +
        '</div>' +
        '<div class="tool-body">' +
          '<div class="tool-sec tool-agent-live-sec" style="display:none">' +
            '<div class="tool-sec-label tool-agent-live-label">Live</div>' +
            '<pre class="tool-pre tool-agent-preview"></pre>' +
          '</div>' +
        '</div>' +
      '</div>';
    stream.appendChild(wrap);
    var card = wrap.querySelector('.tool-card');
    var stopBtn = wrap.querySelector('.tool-stop-btn');
    // 展开/折叠交给 #stream 的委托；这里只绑停止按钮
    stopBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var wid = parseInt(card.getAttribute('data-subagent-id'), 10);
      if (!Number.isFinite(wid)) return;
      try {
        if (window.harnessAPI && typeof window.harnessAPI.cancelSubagent === 'function') {
          window.harnessAPI.cancelSubagent(wid).then(function () {
            stopBtn.disabled = true;
            stopBtn.style.display = 'none';
          }).catch(function () { /* ignore */ });
        }
      } catch (err) { /* ignore */ }
    });
    scrollBottom(false);
    return card;
  }

  /** 主进程推来全量子代理列表：绑定/更新/标记完成 */
  function applySubagents(list) {
    var incoming = {};
    for (var i = 0; i < list.length; i++) incoming[list[i].windowId] = list[i];

    // 1) 已绑定：更新
    for (var widStr in agentCardByWindow) {
      if (!Object.prototype.hasOwnProperty.call(agentCardByWindow, widStr)) continue;
      var wid = parseInt(widStr, 10);
      var card = agentCardByWindow[wid];
      if (!card || !card.parentNode) { delete agentCardByWindow[widStr]; continue; }
      if (incoming[wid]) {
        updateAgentCard(card, incoming[wid]);
      } else {
        // 已消失 → 从映射表移除（防泄漏），标记视觉完成
        delete agentCardByWindow[widStr];
        if (!card.getAttribute('data-agent-done')) {
          card.setAttribute('data-agent-done', '1');
          var b = card.querySelector('.tool-agent-badge');
          var isDyn = card.hasAttribute('data-agent-dynamic');
          if (b) {
            if (isDyn) {
              // 动态卡无 tool-end 兜底，直接标最终态
              b.className = 'tool-badge ok tool-agent-badge';
              b.textContent = '完成';
            } else {
              // 普通卡保留 run class，等 tool-end 覆盖为最终 ok/err
              b.className = 'tool-badge run tool-agent-badge';
              b.textContent = '收尾中';
            }
          }
          var rEl = card.querySelector('.tool-agent-remaining'); if (rEl) rEl.textContent = '';
          var sb = card.querySelector('.tool-stop-btn'); if (sb) sb.style.display = 'none';
          var ls = card.querySelector('.tool-agent-live-sec'); if (ls) ls.style.display = 'none';
        }
      }
    }

    // 2) 新出现的：优先从 pendingAgentCards 按顺序分配；用尽则动态创建
    for (var i2 = 0; i2 < list.length; i2++) {
      var s = list[i2];
      if (agentCardByWindow[s.windowId]) continue;
      var boundCard = null;
      while (pendingAgentCards.length) {
        var c = pendingAgentCards.shift();
        if (!c || !c.parentNode) continue;
        if (c.hasAttribute('data-subagent-id')) continue;
        boundCard = c;
        break;
      }
      if (!boundCard) {
        // runAgents 场景：一个代码块对应 N 个子代理，pending 卡不够 → 动态补卡
        boundCard = createDynamicAgentCard(s);
      }
      boundCard.setAttribute('data-subagent-id', String(s.windowId));
      agentCardByWindow[s.windowId] = boundCard;
      updateAgentCard(boundCard, s);
    }
  }

  // ===== 宠物：挂在输入框上边缘（.composer-inner 是 position:relative）=====
  // 尺寸/开关读主进程 UI 偏好（与纯净模式字号同一份 ui-prefs.json）。
  // 宠物只是装饰：初始化失败一律静默降级，绝不影响对话。
  (function initPet() {
    // 早退也必须裁决状态条显隐：宠物建不出来时它是唯一运行态载体，
    // 不能因为这里 return 就永久留在 .sr-only 里（用户会看不到任何状态）。
    if (!window.CuckooPet) { syncStatusVisibility(); return; }
    var anchor = document.querySelector('.composer-inner');
    if (!anchor) { syncStatusVisibility(); return; }
    /** 按偏好（重）建宠物：设置页改开关/大小时也走这里 */
    function boot(prefs) {
      var p = prefs || {};
      if (pet) { try { pet.destroy(); } catch (e) { /* ignore */ } pet = null; }
      if (p.petEnabled === false) { syncStatusVisibility(); return; }
      var size = typeof p.petSize === 'number' ? p.petSize : 96;
      try {
        pet = window.CuckooPet.create('deepy-whale', size, anchor, {
          // hover 滚轮缩放：40~200px，松手后持久化（不重建宠物，保留动画/位置）
          onResize: function (px) {
            try { if (api.setUiPrefs) api.setUiPrefs({ petSize: px }); } catch (e) { /* ignore */ }
          },
          x: typeof p.petX === 'number' ? p.petX : 0.18,   // 默认偏左：避开居中的「回到底部」按钮
          // 点击彩蛋：每次点一下按轮播顺序换一个（洗牌，不连续重复）。
          // 吐水=idle-spout / 撒花=react-double / 翻跟头=roam-hop / 唱歌=music
          // 拍手=conducting / 递东西=carrying / 醒神=waking / 瞟一眼=idle-look
          clickAnimations: ['idle-spout', 'react-double', 'roam-hop', 'music', 'conducting', 'carrying', 'waking', 'idle-look'],
          onMove: function (ratio) {
            // 拖动结束 → 持久化（只存位置，不触发重建）
            try { if (api.setUiPrefs) api.setUiPrefs({ petX: ratio }); } catch (e) { /* ignore */ }
          },
        });
      } catch (e) { pet = null; }
      // 宠物建出来了 → 状态条隐藏；建失败 → 状态条显形兜底
      syncStatusVisibility();
      if (pet) syncPet();
    }
    try {
      if (api.onPetPrefs) api.onPetPrefs(function (prefs) { boot(prefs); });
      if (api.getUiPrefs) {
        api.getUiPrefs().then(function (r) {
          boot(r && r.success ? r.data : null);
        }).catch(function () { boot(null); });
      } else {
        boot(null);
      }
    } catch (e) { /* ignore */ }
  })();

  if (api.onEvent) {
    var apiUsageEl = document.getElementById('api-usage');
    function renderApiUsage(total) {
      if (!apiUsageEl || !total) return;
      var n = Number(total.total_tokens) || 0;
      if (!n) {
        apiUsageEl.textContent = '';
        apiUsageEl.title = '';
        apiUsageEl.classList.remove('has-data');
        return;
      }
      apiUsageEl.textContent = 'API ' + n.toLocaleString('zh-CN') + ' tok';
      apiUsageEl.classList.add('has-data');
    }
    api.onEvent(function (payload) {
      if (!payload) return;
      // ai-state 是"状态同步"而非"活动"：它每 2 秒心跳一次，若无差别续命，
      // lastActivityAt 永远新鲜 → onAiState / 1.5s 兜底的静默判据永不成立，
      // AI 侧已停止（如限流超上限、请求报错、网页静默崩溃）时界面会永久卡在运行中。
      // 真在生成时由 onAiState(generating=true) 分支自己续命，不受影响。
      if (payload.type !== 'ai-state') lastActivityAt = Date.now();
      switch (payload.type) {
        case 'tps': {
          if (api.updateTps && Number(payload.tps) > 0) {
            Promise.resolve(api.updateTps(Number(payload.tps).toFixed(1))).catch(function () { /* ignore */ });
          }
          break;
        }
        case 'usage': {
          renderApiUsage(payload.total || payload.usage);
          var uTotal = payload.total || payload.usage || {};
          if (api.updateTokenUsage) {
            Promise.resolve(api.updateTokenUsage({
              context: Number(payload.context) || 0,
              cumulative: Number(uTotal.total_tokens) || 0,
              windowCumulative: Number(uTotal.total_tokens) || 0,
            })).catch(function () { /* ignore */ });
          }
          if (api.updateTps && Number(payload.tps) > 0) {
            Promise.resolve(api.updateTps(Number(payload.tps).toFixed(1))).catch(function () { /* ignore */ });
          }
          break;
        }
        case 'subagents': applySubagents(payload.subagents || []); break;
        case 'user':
          // 远程（手机端）发来的用户消息：必须同时渲染 DOM + 写入历史，
          // 否则手机重连补发历史时看不到自己发过的话（本函数只做 addUser 会丢历史）。
          // 本地发送路径走 send() 里的 pushHist，不经过这里。
          if (payload.text && payload.text.trim()) {
            addUser(payload.text);
            pushHist({ t: 'user', text: payload.text });
          }
          break;
        case 'stream': cancelGoalNudge(); onStream(payload.think, payload.text, payload.finished); break;
        case 'assistant-done': {
          var adRaw = payload.text || '';
          // 正文不做任何删改：工具调用块由 bridge 的 stripToolBlocks 负责剥离（仅剥 cuckoo 块，js 示例保留）。
          // 这里仅在「计划模式草拟阶段」识别模型偶尔写出的裸 JSON 计划，让面板仍可用。
          if (planState && planState.phase === 'draft') {
            var adTodos = tryParseTodoJson(adRaw);
            if (adTodos && adTodos.length) {
              planBySession[scopedSessionKey()] = adTodos;
              renderPlan(adTodos);
              pushHist({ t: 'plan', todos: adTodos });
            }
          }
          var adText = adRaw.trim();
          var adThink = (cur && cur.thinkBody) ? cur.thinkBody.textContent : '';
          // 服务端权威消息 id（供「真截断」定位；平台未提供时为 null）
          // 注：仅 DeepSeek 产出 number 型 responseMessageId（截断功能本身也仅 DeepSeek 支持）；
          // 其他平台（如 ChatGPT 产出 string）此处置 null，截断按钮会温柔拒绝。
          var adWebMsgId = (payload.msgIds && typeof payload.msgIds.responseMessageId === 'number') ? payload.msgIds.responseMessageId : null;
          onAssistantDone(adRaw, payload.hasTool);
          if (adText && adText !== lastPushedAssistant) { lastPushedAssistant = adText; pushHist({ t: 'assistant', text: adRaw, think: adThink, webMsgId: adWebMsgId }); }
          // 草拟阶段拿到计划条目 → 立刻进闸门（条目来自 todoWrite 工具或裸 JSON 识别）
          if (planState && planState.phase === 'draft' && planBySession[scopedSessionKey()] && planBySession[scopedSessionKey()].length) planAwaitConfirm();
          // 执行阶段：模型在索要用户输入 → 停下等，绝不硬催（否则会刷成重复索要）
          if (planIsExecuting() && asksForUserInput(adText)) planBlockedOnUser();
          if (goal && !goal.done && !goal.paused) checkProgress(adText);
          else if (planIsExecuting()) checkPlanProgress(adText);
          scheduleGoalNudge();
          break;
        }
        case 'plan': {
          planBySession[scopedSessionKey()] = payload.todos || [];
          renderPlan(payload.todos);
          renderPlanBar();
          pushHist({ t: 'plan', todos: payload.todos || [] });
          // 草拟阶段收到计划条目 → 进入待确认闸门（绝不自动开跑）
          if (planState && planState.phase === 'draft' && planBySession[scopedSessionKey()].length) planAwaitConfirm();
          // 执行阶段：全部步骤完成 → 收尾
          else if (planState && planState.phase === 'exec' && planBySession[scopedSessionKey()].length && !planHasPending()) finishPlan();
          break;
        }
        case 'goal-done': onGoalDone(); break;
        // 框架侧投递（系统提示词 / 工具结果回传 / 看门狗 / 重试 / 压缩等）：
        // 内容不显示（底层指令），但必须体现"AI 页面正在被驱动"。
        case 'framework-send': onFrameworkSend(payload.tag); break;
        case 'framework-preparing': onFrameworkSend(payload.tag, true); break;
        case 'send-pause': {
          var wasPauseActive = sendPauseActive;
          sendPauseActive = !!payload.active;
          pauseDurationMs = payload.active ? (payload.durationMs || 0) : 0;
          if (sendPauseActive) {
            pauseCount++;
            sendStartAt = Date.now();
          } else if (wasPauseActive) {
            // 长暂停结束：chat-input 在 didLongPause 分支已把常规延迟清零，消息即刻发出，
            // 不存在"等待发送"窗口。必须在此停表——否则 sendStartAt 被重置为当前时刻，
            // renderSendTick 会从 0 重新计秒，显示一段并不存在的「等待发送 Ns」。
            stopSendTick();
            // 但 tool-end 为了保活 sendTick 仍把 generating 置为 true；
            // 此时若直接 syncPet() 会命中 generating 分支，宠物先冒「生成中…」，
            // 等 framework-send 到达才冒「把结果发给 AI…」，状态顺序颠倒。
            // 所以先进入明确的等待投递态，真正的「已发送」交给 framework-send 接管。
            if (statusText) statusText.textContent = '正在发送…（工具结果）';
            petMood('waiting');
            petBubble('把结果发给 AI…', true);
          }
          if (sendPauseActive) {
            syncPet();
            startSendTick(0);
          } else if (sendTickTimer) {
            renderSendTick();
          }
          break;
        }
        // 投递回执（事件通道兜底，与 invoke 返回二选一到达）：按 requestId 配对 settle 草稿，幂等
        case 'send-result':
          settleDraft(payload.requestId, payload.success === true || isSoftSendFailure(payload));
          break;
        // 任务空闲（observer 权威判定：本轮回复无工具调用 = 真的结束）→ 收尾
        case 'task-idle': onTaskIdle(); break;
        // AI 页面权威生成状态（每 2 秒心跳）→ 校正运行态，解套"卡在运行中"
        case 'ai-state': onAiState(!!payload.generating); break;
        // 自动重试状态（等待 / 耗尽 / 取消）：纯净模式看不到 AI 页面的倒计时浮层，需显式同步
        case 'retry-state': onRetryState(payload.state, payload.delayMs, payload); break;
        case 'assistant': {
          var aText = (payload.text || '').trim();
          onAssistantDone(payload.text, payload.hasTool);
          var aWebMsgId = (payload.msgIds && typeof payload.msgIds.responseMessageId === 'number') ? payload.msgIds.responseMessageId : null;
          if (aText && aText !== lastPushedAssistant) { lastPushedAssistant = aText; pushHist({ t: 'assistant', text: payload.text, webMsgId: aWebMsgId }); }
          break;
        }
        case 'tool-start': cancelGoalNudge();
          stopSendTick(); // 新一轮工具开始 = 上一轮的"结果待发送"窗口已结束
          // 中止后、尚未开始新任务时到达的工具开始事件：只渲染卡片，不重新置忙
          if (!aborted()) { toolRunningCount++; syncBusyIndicators(); startToolTick(); }
          // 工具调用开始 = 当前助手回合结束：收尾思考块并关闭当前气泡，避免"思考中…"悬留
          if (cur) { try { var tl0 = cur.thinkBody ? cur.thinkBody.textContent : ''; if (tl0 && cur.thinkLabel) cur.thinkLabel.textContent = '已思考 (' + countThinkChars(tl0) + ' 字)'; } catch (e) { /* ignore */ } clearPendingBubble(); }
          addToolStart(payload.code); setStatus('工具执行中…', 'busy'); pushHist({ t: 'tool', code: payload.code, success: null, output: '', error: '' }); break;
        case 'tool-end': if (toolRunningCount > 0) toolRunningCount--; if (toolRunningCount <= 0) stopToolTick(); addToolEnd(payload.success, payload.output, payload.error, payload.code);
          // 宠物即时反馈：工具失败 → error 表情 + 提示；成功不打扰（等整轮结束的 attention）
          if (payload.success === false) {
            flashPet('error');
            petBubble('出错了，点开看看', false, 3600);
            petMood('error');
          }
          // 工具结束不等于任务结束，但也不等于"仍在生成"：
          // 还有工具在跑 → 工具运行中；否则等模型产生下一轮输出（task-idle / 流式事件会接管）。
          // 原先无条件置 busy 会在收尾事件丢失时把状态永久钉在运行态。
          lastActivityAt = Date.now();
          if (toolRunningCount > 0) {
            setStatus('工具执行中…', 'busy');
          } else if (generating) {
            if (apiTransportMode) {
              // API 模式：工具结果被立即注入下一轮请求（runtime 没有拟人化延迟），
              // 这段窗口实际是"模型正在基于工具结果思考"，没有"等待发送"一说。
              // 若沿用 startSendTick 会显示「结果待发送（工具 Ns · 延迟 Ns）」——延迟 Ns 一直
              // 自增且窗口内模型静默思考时 onStream 不刷新，看着像卡死。直接标"模型思考中"，
              // 出字后由 onStream 接管切"模型输出中"。
              stopSendTick(); // 防御：API 模式本不该有 sendTick，清掉任何残留
              setStatus('模型思考中…', 'busy');
            } else {
              // 网页模式：工具跑完 → 模拟人类打字延迟 6~16s → 才发下一轮。AI 页面确实没在
              // 生成，显示「结果待发送（工具 Ns · 延迟 Ns）」让用户看出是在等发送而不是卡住。
              // 工具耗时取整段工具执行时长（多工具并行时为最早的 start 起算）。
              var execSec = toolStartAt > 0 ? Math.floor((lastActivityAt - toolStartAt) / 1000) : 0;
              // 工具跑完、结果还在拟人化延迟里没发出：此时 AI 页面并未生成，不能写"思考中"。
              // 占位用"工具结果待发送"，紧接 startSendTick 接管为精确的「结果待发送（工具 Ns · 延迟 Ns）」。
              setStatus('工具结果待发送…', 'busy');
              startSendTick(execSec);
            }
          } else {
            stopSendTick();
          }
          syncBusyIndicators(); {
          // 更新最近一个"未完成"的工具历史（从后往前找 success===null）
          for (var ti = history.length - 1; ti >= 0; ti--) {
            if (history[ti].t === 'tool' && history[ti].success === null) {
              history[ti].success = payload.success; history[ti].output = payload.output; history[ti].error = payload.error; scheduleSaveHist(); break;
            }
          }
          // 工具全部结束且无生成中：补一次续跑判定。
          // （assistant-done 时若工具仍在跑会被 isBusy 挡掉，工具循环里没有这个钩子就永远不推进）
          if (!isBusy()) scheduleGoalNudge();
          break;
        }
        case 'session-changed': onSessionChanged(payload.sessionId, payload.providerId, payload.profileId, payload.apiSessionId); if (apiTransportMode) refreshApiSessionList(); break;
        // 主进程切换了 active 会话（新建/删除/切换）：这里只刷新列表，
        // 正文切换由显式 onSessionChanged/reset 完成，避免把旧界面历史写到新 session 的 key。
        case 'api-session':
          if (apiTransportMode) refreshApiSessionList();
          break;
        // 新对话：**完整丢弃**当前视图。
        // 不能靠 session-changed 代劳 —— 首页 URL 无会话 id，sid 是空串，
        // 会命中 onSessionChanged 首行的 `sid === currentSessionId` 早退，什么都清不掉。
        case 'reset': resetConversation(payload && payload.apiSessionId); if (apiTransportMode) refreshApiSessionList(); break;
        case 'status': setStatus(payload.text, payload.busy ? 'busy' : 'ready'); break;
        case 'notice': if (payload.text) appendSystem(payload.text); break;
      }
    });
  }

  /** 追加文本到输入框末尾；autoSend=true 时回显后直接发送——供"最近"快捷项 */
  function appendToInput(text, autoSend) {
    if (typeof text !== 'string' || !text) return;
    var cur = input.value || '';
    var next = cur ? (cur + '\n' + text) : text;
    input.value = next;
    try { input.focus(); } catch (e) { /* ignore */ }
    try { input.setSelectionRange(next.length, next.length); } catch (e) { /* ignore */ }
    if (autoSend) {
      // 与 Enter 一致：忙时入队（不打断当前任务），空闲时直接发送
      try { if (isBusy()) { tryEnqueue(); } else { send(); } } catch (e) { /* ignore */ }
    }
  }
  if (api.onAppendInput) {
    api.onAppendInput(function (text, autoSend) { appendToInput(text, autoSend); });
  }

  // ===== 自动切换倒计时（限流触发，3s 可取消）=====
  if (api.onSwitchCountdown) {
    api.onSwitchCountdown(function (data) {
      var box = document.getElementById('switch-countdown');
      var txt = document.getElementById('switch-countdown-text');
      if (!box) return;
      var secs = (data && data.seconds) || 3;
      var remain = secs;
      if (txt) txt.textContent = '账号限流，' + remain + ' 秒后自动切换到组内其他窗口…';
      box.classList.remove('cuckoo-hidden');
      var timer = setInterval(function () {
        remain -= 1;
        if (remain <= 0) { clearInterval(timer); box.classList.add('cuckoo-hidden'); return; }
        if (txt) txt.textContent = '账号限流，' + remain + ' 秒后自动切换到组内其他窗口…';
      }, 1000);
    });
  }
  var switchCancelBtn = document.getElementById('switch-countdown-cancel');
  if (switchCancelBtn) {
    switchCancelBtn.addEventListener('click', function () {
      try { if (api.cancelSwitch) api.cancelSwitch(); } catch (e) { /* ignore */ }
      var box = document.getElementById('switch-countdown');
      if (box) box.classList.add('cuckoo-hidden');
    });
  }

  // ===== 发送队列（运行中排队待发消息，任务空闲自动发下一条）=====
  var sendQueue = []; // { text, files, hints }
  var flushingSuppressed = false; // "立即发送某条"操作期间临时抑制自动排空（挡住 stop() 引发的连带 flush）；操作结束即恢复
  var manualSendInFlight = false; // 手动"立即发送"在途：stop() 会同步复位状态使 isBusy() 变 false，须靠此标志防连点误走"空闲直发"分支
  // "立即发送"等待令牌：切会话 / 新对话（clearTransientState）时自增，使在途的 waitForAiIdleThenSend 作废，
  // 避免其到点把旧消息发进刚切换/刚清空的新会话（同"回填串台"性质）。
  var manualSendToken = 0;
  var sendQueueEl = document.getElementById('send-queue');
  function doSendQueueItem(it) {
    manualSendInFlight = true;
    clearAbortSuppression();
    try {
      // 直接原子化发送队列项，无需将内容写入输入框再清空
      send(it.text, it.files, it.hints);
    } finally {
      manualSendInFlight = false;
      // 延后微小时间恢复队列排空，确保 send() 内部异步状态及 IPC 投递已稳定占位，避免连带排空抢发
      setTimeout(function () { flushingSuppressed = false; }, 300);
    }
  }

  /**
   * 停止当前任务后，等旧任务停止（尾部事件过去）再发出该条。
   * 旧实现只等固定 80ms —— 若网页侧收尾慢于 80ms，旧任务的尾部事件（流式帧 / 回复完成 /
   * 工具结果回传）会在新任务开始后到达，被算进新对话（回填）。
   * 判据：
   *   1) 事件静默期——自 max(stop 时刻, 最近事件) 起持续 AI_STOP_QUIET_MS 无事件到达；
   *      lastActivityAt 由 onEvent 每次刷新，旧任务真在吐内容时静默期不会满足；
   *   2) 网页生成状态已停（!aiPageGenerating）——叠加兜底；
   *   3) 超时 AI_STOP_WAIT_MAX_MS —— 网页异常不停时照常发出，避免卡死。
   * 已知残留边界：本判据靠"事件驱动"，无法覆盖"间隔 > 静默期(300ms) 的孤立慢尾事件"
   *   （如 stop 后 >300ms 才到的单个 tool-end）。这类极少数情况仍可能回填；属启发式固有权衡。
   * 在途等待用 manualSendToken 认领：切会话/新对话会自增令牌使其作废，避免发进新会话。
   */
  function waitForAiIdleThenSend(it) {
    var stopAt = Date.now();
    var myToken = ++manualSendToken; // 认领本次等待；切会话/新对话会自增使本次作废
    function tick() {
      if (myToken !== manualSendToken) {
        flushingSuppressed = false;
        manualSendInFlight = false;
        return; // 已切会话/新对话：放弃发送（该消息不应进入新会话）
      }
      var quiet = Date.now() - Math.max(stopAt, lastActivityAt);
      if ((!aiPageGenerating && quiet >= AI_STOP_QUIET_MS) || Date.now() - stopAt >= AI_STOP_WAIT_MAX_MS) {
        clearAbortSuppression();
        doSendQueueItem(it);
        return;
      }
      setTimeout(tick, AI_STOP_POLL_MS);
    }
    setTimeout(tick, 0);
  }

  /** 立即发送队列中的某一项：移出队列并立刻发出。
   *  严格遵守顺序：先停止任务 -> 清空输入框 -> 等待停止稳定 -> 回显队列文字 -> 发送。
   *  手动插队后暂停"任务结束自动排空"，避免剩余队列被连带发出去。 */
  function sendQueueItemNow(it) {
    var at = sendQueue.indexOf(it);
    if (at < 0) return;
    // 空消息（无正文/附件/指令）直接忽略：send() 会早退，splice 后会造成静默丢失
    if (!(it.text && it.text.trim()) && !(it.files && it.files.length) && !(it.hints && it.hints.length)) {
      return;
    }
    // 已有一条"立即发送"在途：忽略后续点击，避免两条同时插队导致顺序错乱
    if (manualSendInFlight) return;
    sendQueue.splice(at, 1);
    flushingSuppressed = true; // 操作期间临时抑制自动排空（避免 stop() 后队列被连带发出）
    renderSendQueue();
    var wasBusy = isBusy();
    manualSendInFlight = true;
    // 1. 确保队列发送先停止任务
    try { stop(); } catch (e) { /* ignore */ }
    // 2. 彻底清空输入框（移除旧草稿/残留任务结果）
    input.value = '';
    pendingFiles = [];
    pendingHints = [];
    renderAttach();
    renderHints();
    // 3. 等待停止稳定后再回显队列文字发送
    if (wasBusy) {
      waitForAiIdleThenSend(it);
    } else {
      setTimeout(function () {
        doSendQueueItem(it);
      }, 50);
    }
  }
  function renderSendQueue() {
    if (!sendQueueEl) return;
    sendQueueEl.innerHTML = '';
    if (!sendQueue.length) { sendQueueEl.classList.remove('show'); return; }
    sendQueueEl.classList.add('show');
    var head = document.createElement('div');
    head.className = 'sq-head';
    head.innerHTML = '<span>待发队列</span><span class="sq-count">' + sendQueue.length + '</span><span>条 · 当前任务结束后自动发送</span>';
    sendQueueEl.appendChild(head);
    for (var i = 0; i < sendQueue.length; i++) {
      (function (idx) {
        var it = sendQueue[idx];
        var row = document.createElement('div');
        row.className = 'sq-item';
        var preview = it.text || '';
        if (it.files && it.files.length) preview = '[附件 ' + it.files.length + '] ' + preview;
        // 技能/工具等隐藏指令：以 chip 形式在预览前展示（只有 hint、没有正文时不再显示"[空消息]"）
        var hintLabels = (it.hints || []).filter(function (h) { return !h.isGoal && !h.isPlan && h.label; }).map(function (h) { return h.label; });
        var hintChipsHtml = hintLabels.length
          ? '<span class="sq-hints">' + hintLabels.map(function (l) { return '<span class="hint-chip"><span class="hc-label">' + esc(l) + '</span></span>'; }).join('') + '</span>'
          : '';
        if (!preview && !hintLabels.length && !(it.files && it.files.length)) preview = '[空消息]';
        row.innerHTML =
          '<div class="sq-actions">' +
            '<button class="sq-btn sq-edit-btn"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11 2.5l2.5 2.5-8 8L2 14l1-3.5z"/></svg></button>' +
            '<button class="sq-btn sq-send-btn" title="立即发送"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3M8 3l-4 4M8 3l4 4"/></svg></button>' +
            '<button class="sq-btn sq-del"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>' +
          '</div>' +
          hintChipsHtml +
          '<span class="sq-text"></span>';
        var textEl = row.querySelector('.sq-text');
        textEl.textContent = preview;
        // 编辑图标 = 同「点击文本」
        row.querySelector('.sq-edit-btn').addEventListener('click', function () { textEl.click(); });
        // 点击文本 → 变多行文本域编辑（Ctrl+Enter/失焦保存，Esc 取消，Enter 换行）
        textEl.addEventListener('click', function () {
          if (row.querySelector('.ck-mledit')) return;
          var inp = document.createElement('textarea');
          inp.className = 'ck-mledit';
          inp.rows = 1;
          // 全程用对象引用 it（而非 idx）：编辑期间 flush 可能移走队首导致 idx 错位
          inp.value = it.text;
          textEl.replaceWith(inp);
          autoGrowTextarea(inp);
          inp.focus();
          try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (e) { /* ignore */ }
          var done = false;
          function commit(save) {
            if (done) return; done = true;
            // 仅当该项仍在队列中才写回（已被 flush 发出则不改）
            if (save && sendQueue.indexOf(it) >= 0) it.text = inp.value;
            renderSendQueue();
          }
          inp.addEventListener('input', function () { autoGrowTextarea(inp); });
          inp.addEventListener('keydown', function (ev) {
            // 多行：Enter 换行，Ctrl/Cmd+Enter 提交，Esc 取消
            if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); commit(true); }
            else if (ev.key === 'Escape') { ev.preventDefault(); commit(false); }
            ev.stopPropagation();
          });
          inp.addEventListener('blur', function () { commit(true); });
        });
        // 立即发送该条：移到队首优先；空闲则马上发出
        row.querySelector('.sq-send-btn').addEventListener('click', function () { sendQueueItemNow(it); });
        row.querySelector('.sq-del').addEventListener('click', function () {
          // 用对象引用删除，防止 flush 移走队首后 idx 错删他项
          var at = sendQueue.indexOf(it);
          if (at >= 0) sendQueue.splice(at, 1);
          renderSendQueue();
        });
        sendQueueEl.appendChild(row);
      })(i);
    }
  }
  /** 把当前输入内容加入发送队列（goal/plan 指令不入队，保持即时语义）。返回是否入队。 */
  function tryEnqueue() {
    var text = input.value.trim();
    var files = pendingFiles.slice();
    var hints = pendingHints.slice();
    if (!text && files.length === 0 && hints.length === 0) return false;
    var hasGoalChip = false, hasPlanChip = false;
    for (var gi = 0; gi < hints.length; gi++) {
      if (hints[gi].isGoal) hasGoalChip = true;
      if (hints[gi].isPlan) hasPlanChip = true;
    }
    // goal/plan 指令：保持原行为（运行中忽略，不排队）
    if (hasGoalChip || hasPlanChip || /^\/goal(\s|$)/.test(text) || /^\/plan(\s|$)/.test(text)) return false;
    sendQueue.push({ text: text, files: files, hints: hints });
    input.value = '';
    input.style.height = 'auto';
    pendingFiles = [];
    pendingHints = [];
    renderAttach();
    renderHints();
    renderSendQueue();
    return true;
  }
  /** 空闲时取出队列首条并发送；返回是否确实发送了 */
  function maybeFlushQueue() {
    // "立即发送某条"操作期间临时抑制（其余时候队列照常自动排空）
    if (flushingSuppressed) return false;
    // 用户主动停止（aborted）后不自动发，保留队列等用户决定
    if (isBusy() || aborted() || !sendQueue.length) return false;
    var item = sendQueue.shift();
    renderSendQueue();
    // 备份用户此刻正在输入的内容与待发附件（flush 不应打断用户输入）
    var savedInput = input.value;
    var savedFiles = pendingFiles.slice();
    var savedHints = pendingHints.slice();
    // 直接传入 item 字段发送，彻底避免触碰用户正在打字的 input.value 与附件
    send(item.text, item.files, item.hints);
    // 恢复用户输入（send 内部亦未污染 input.value，双重保障不丢输入）
    input.value = savedInput;
    pendingFiles = savedFiles;
    pendingHints = savedHints;
    renderAttach();
    renderHints();
    autoGrowInput();
    return true;
  }

  // ===== 右侧对话快捷导航（用户消息锚点）=====
  // 注意：#conv-nav 在 <script> 之后解析，脚本执行时可能尚不存在 → 惰性获取
  var convNavEl = null;
  // 鼠标进入导航 → 正文与导航都平滑滚到底（用户明确要求：进导航就是要看最新）。
  // 用 mouseenter（进入一次触发）而非 mouseover（持续触发）：
  // 进入后用户仍可用滚轮在导航里往上翻历史锚点，不会被反复拽回底部。
  // 离开再进入才会再次触发，符合"想回最新就把鼠标移过去"的直觉。
  var convNavHoverBound = false;
  function bindConvNavHoverOnce() {
    if (convNavHoverBound) return;
    var el = getConvNavEl();
    if (!el) return;
    convNavHoverBound = true;
    el.addEventListener('mouseenter', function () {
      pinBottom = true;
      // 先中止可能在跑的 settle（流式贴底的重试循环），否则它会把 scrollTop 又拉回，
      // 与本次动画互相覆写。settle 状态字段全部复位。
      _settleGen++;
      if (_settleTimer) { clearTimeout(_settleTimer); _settleTimer = null; }
      if (_settleCleanup) { try { _settleCleanup(); } catch (_) {} _settleCleanup = null; }
      resetExpectVars();
      suppressPin = false;
      // 平滑滚到底（约 220ms 缓动）。两个元素独立动画，互不阻塞。
      smoothScrollToBottom(stream, 220);
      smoothScrollToBottom(el, 220);
    });
  }
  // 平滑滚到底（用于 hover 导航）：约 dur 毫秒 cubic ease-out 缓动。
  // 用 WeakMap 按元素存 token：重复调用时旧动画自动作废，不会两个 rAF 循环抢写 scrollTop。
  // 页面隐藏（WebContentsView）时 rAF 被挂起 → 直接瞬时到位，避免动画永不执行。
  var smoothBottomTokens = new WeakMap();
  function smoothScrollToBottom(el, dur) {
    if (!el) return;
    var target = el.scrollHeight - el.clientHeight;
    var start = el.scrollTop;
    if (Math.abs(target - start) < 2) return;
    var token = (smoothBottomTokens.get(el) || 0) + 1;
    smoothBottomTokens.set(el, token);
    if (document.hidden) { el.scrollTop = target; return; }
    var t0 = performance.now();
    var d = dur || 220;
    function ease(x) { return 1 - Math.pow(1 - x, 3); }
    function step(now) {
      if (smoothBottomTokens.get(el) !== token) return;
      var p = Math.min(1, (now - t0) / d);
      el.scrollTop = start + (target - start) * ease(p);
      if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }
  function getConvNavEl() {
    if (!convNavEl) {
      convNavEl = document.getElementById('conv-nav');
      if (convNavEl) bindConvNavHoverOnce();
    }
    return convNavEl;
  }
  // 导航自身通过 updateConvNavActive 高亮"当前可见的第一条"。
  /** 统计字数：中文按字算，英文/数字按单词算，忽略空白和标点 */
  function countThinkChars(text) {
    if (!text) return 0;
    var chinese = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
    var english = (text.match(/[a-zA-Z0-9_]+/g) || []).length;
    return chinese + english;
  }
  /** 快速平滑滚动：约 180ms 缓动到目标（比浏览器原生 smooth 快很多） */
  var fastScrollToken = 0;
  function fastScrollTo(el) {
    if (!el) return;
    // 点击导航跳转 = 明确的"离开底部"意图，必须先中止 settle，
    // 否则 settle 的后续 step 会把 scrollTop 又拉回底部，覆盖本次跳转（实测踩过）。
    pinBottom = false;
    suppressPin = false;
    _settleGen++;
    if (_settleTimer) { clearTimeout(_settleTimer); _settleTimer = null; }
    if (_settleCleanup) { try { _settleCleanup(); } catch (_) {} _settleCleanup = null; }
    resetExpectVars();
    var target = el.offsetTop - 12;
    var start = stream.scrollTop;
    var dist = target - start;
    if (Math.abs(dist) < 2) { stream.scrollTop = target; return; }
    // 连点：自增令牌，旧动画帧检测到令牌过期即停止，避免多个 rAF 循环互相覆盖
    var token = ++fastScrollToken;
    // 页面隐藏时 rAF 被浏览器挂起，动画永不执行 → 直接瞬时到位（实测踩过：
    // harness 在 WebContentsView 里始终 hidden，点导航完全无反应）。
    if (document.hidden) {
      stream.scrollTop = target;
      return;
    }
    var dur = 180, t0 = performance.now();
    function ease(x) { return 1 - Math.pow(1 - x, 3); }
    function step(now) {
      if (token !== fastScrollToken) return;
      var p = Math.min(1, (now - t0) / dur);
      stream.scrollTop = start + dist * ease(p);
      if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }
  // 离屏测量探针：复用一个节点（避免每条消息都 create/append/remove DOM）
  var measureProbe = null;
  /** 离屏测量文本宽度是否超过展开面板文本区宽度（约 240px），用于决定是否弹提示 */
  function textOverflowsPanel(text) {
    if (!measureProbe) {
      measureProbe = document.createElement('span');
      measureProbe.style.cssText = 'position:absolute;left:-9999px;top:-9999px;white-space:nowrap;font-size:12px;visibility:hidden;';
      document.body.appendChild(measureProbe);
    }
    measureProbe.textContent = text;
    return measureProbe.offsetWidth > 240;
  }
  function updateConvNav() {
    var convNavEl = getConvNavEl();
    if (!convNavEl) return;
    var users = stream.querySelectorAll('.msg.user');
    // 少于 2 条用户消息时不显示，避免噪音
    if (users.length < 2) { convNavEl.classList.remove('show'); convNavEl.innerHTML = ''; return; }
    convNavEl.classList.add('show');
    convNavEl.innerHTML = '';
    for (var i = 0; i < users.length; i++) {
      (function (idx) {
        var dot = document.createElement('div');
        dot.className = 'conv-nav-dot';
        var full = (users[idx].textContent || '').replace(/\s+/g, ' ').trim();
        // 仅当文本超过展开面板宽度（会被省略号截断）才挂 tooltip —— 不溢出不弹
        if (full && textOverflowsPanel(full)) dot.setAttribute('data-tooltip', full);
        var txt = document.createElement('span');
        txt.className = 'cn-text';
        // 显示完整文本，靠 CSS max-width + 省略号做视觉裁剪（不预先截断，否则测不出溢出）
        txt.textContent = full || ('第 ' + (idx + 1) + ' 条');
        var bar = document.createElement('span');
        bar.className = 'cn-bar';
        dot.appendChild(txt);
        dot.appendChild(bar);
        dot.addEventListener('click', function () {
          try { fastScrollTo(users[idx]); }
          catch (e) { stream.scrollTop = users[idx].offsetTop; }
        });
        convNavEl.appendChild(dot);
      })(i);
    }
    updateConvNavActive();
    // 新增锚点后若正文处于贴底状态，导航也跟到底（否则新消息的锚点被挤出可视区）
    if (pinBottom) syncConvNavBottom();
  }
  // 滚动高频：用 rAF 节流，每帧最多重算一次（避免每次 scroll 都 O(N) reflow）
  var convNavRafPending = false;
  function scheduleConvNavActive() {
    if (convNavRafPending) return;
    convNavRafPending = true;
    var fire = function () { convNavRafPending = false; try { updateConvNavActive(); } catch (e) { /* ignore */ } };
    // 页面隐藏时 rAF 不触发 → active 高亮永远不更新，导航看起来"卡住"。
    // setTimeout 兜底（hidden 下会被节流到 ~600ms，但至少能更新）。
    if (document.hidden) setTimeout(fire, 100);
    else requestAnimationFrame(fire);
  }
  function updateConvNavActive() {
    var convNavEl = getConvNavEl();
    if (!convNavEl || !convNavEl.classList.contains('show')) return;
    var users = stream.querySelectorAll('.msg.user');
    var dots = convNavEl.querySelectorAll('.conv-nav-dot');
    if (!users.length || !dots.length) return;
    var best = 0;
    var streamTop = stream.getBoundingClientRect().top;
    for (var i = 0; i < users.length; i++) {
      var top = users[i].getBoundingClientRect().top - streamTop;
      if (top <= 80) best = i;
    }
    for (var j = 0; j < dots.length; j++) dots[j].classList.toggle('active', j === best);
  }

  function send(overrideText, overrideFiles, overrideHints) {
    var hasOverride = (overrideText !== undefined);
    var text = hasOverride ? (overrideText || '').trim() : input.value.trim();
    var files = hasOverride ? (overrideFiles || []).slice() : pendingFiles.slice();
    var hints = hasOverride ? (overrideHints || []).slice() : pendingHints.slice();
    console.log('[harness] send() 调用, text 长度=' + text.length + ', files=' + files.length + ', hints=' + hints.length);
    if (!text && files.length === 0 && hints.length === 0) return;
    clearAbortSuppression(); // 新任务：解除中止后的抑制窗口
    resetPlanDrive(); // 新任务：重置计划驱动轮数
    resetStreamRender(); // 新任务：复位上一轮可能残留的流式标记（防前缀巧合吞字）
    hideSlashMenu();
    // 普通直发才存草稿（override 为远程/内部投递，无用户输入框可回填）。
    // 清空前保存原文；投递失败且输入框仍为空时回填，用户已打新内容则不覆盖。
    var draftRequestId = hasOverride ? null : newRequestId();
    if (!hasOverride) {
      dropExpiredDraft();
      pendingDraft = { requestId: draftRequestId, text: text, at: Date.now() };
      input.value = '';
      inputMinH = 84;            // 复位手动拖拽高度
      input.style.height = 'auto';
    }
    // 目标："/goal xxx" 或带"目标"chip（与"计划"同款）
    var displayText = text, sendText = text;
    var goalText = null;
    var hasGoalChip = false, hasPlanChip = false;
    for (var gi = 0; gi < hints.length; gi++) {
      if (hints[gi].isGoal) hasGoalChip = true;
      if (hints[gi].isPlan) hasPlanChip = true;
    }
    if (hasGoalChip) { goalText = text; }
    else if (/^\/goal(\s|$)/.test(text)) { goalText = text.replace(/^\/goal\s*/, '').trim(); }
    // 计划："/plan [任务描述]" 或带"计划"chip —— harness 层显式解析，进入计划（闸门）模式
    if (!hasGoalChip && !goalText && (hasPlanChip || /^\/plan(\s|$)/.test(text))) {
      var planArg = hasPlanChip ? text : text.replace(/^\/plan\s*/, '').trim();
      if (!planArg && planState && !planIsWaiting()) {
        // 无参数且计划已就绪/执行中 = 查看状态
        var doneCount = 0, all = planTodos();
        for (var pi = 0; pi < all.length; pi++) { if (String(all[pi].status || '').toLowerCase() === 'completed') doneCount++; }
        var phaseLabel = { draft: '生成计划中', confirm: '待确认', exec: '执行中', done: '已完成' }[planState.phase] || '计划';
        appendSystem('当前计划：' + phaseLabel + ' · 步骤 ' + doneCount + '/' + all.length +
          (planState.phase === 'exec' ? ' · 迭代 ' + planState.round + ' · ' + fmtElapsed(planElapsedMs()) : ''));
        input.focus();
        return;
      }
      if (planArg) {
        startPlanMode(planArg);
        displayText = '[计划] ' + planArg;
        sendText = buildPlanSendText(planArg);
      } else {
        appendSystem('用法：/plan <任务描述> —— 先列出计划条目，确认后再执行');
        input.focus();
        return;
      }
    }
    if (goalText !== null) {
      if (!goalText) {
        // 无参数 = 查看当前目标（对齐 DSH 的"设置或查看"语义）
        if (goal) {
          appendSystem('当前目标：' + goal.text + '（' + (goal.done ? '已完成' : (goal.paused ? '已暂停' : '进行中')) +
            ' · 迭代 ' + Math.max(1, goal.round || 0) + (goal.maxIterations ? '/' + goal.maxIterations : '') + ' · ' + fmtElapsed(goalElapsedMs()) + '）');
        } else {
          appendSystem('用法：/goal <目标描述> —— 设定后自动多轮推进，目标完成后自动结束；也可点「暂停」中止当前任务、点「退出」彻底停止');
        }
        input.focus();
        return;
      }
      startGoal(goalText);
      displayText = '[目标] ' + goalText;
      sendText = buildGoalSendText(goalText);
    }
    // 隐藏指令（技能/工具/计划）：附加到发给 AI 的文本，但不进对话气泡
    var hintText = hints.length ? hints.filter(function (h) { return !h.isGoal && !h.isPlan; }).map(function (h) { return h.text; }).join('\n') : '';
    if (hintText) sendText = (hintText + '\n' + sendText).trim();
    var attachNote = files.length ? ('[附件 ' + files.length + ' 个] ') : '';
    // 气泡：文字与"技能/工具标签"分离存储 —— 文字进 text，标签进 hints（渲染为 chip）
    var chipLabels = hints.filter(function (h) { return !h.isGoal && !h.isPlan; }).map(function (h) { return h.label; });
    var bubbleText;
    if (displayText !== text) bubbleText = displayText;
    else if (text) bubbleText = text;
    else bubbleText = '';
    var userHistItem = { t: 'user', text: attachNote + bubbleText };
    if (chipLabels.length) userHistItem.hints = chipLabels;
    pushHist(userHistItem);
    addUser(attachNote + bubbleText, userHistItem);
    if (!hasOverride) {
      pendingFiles = [];
      pendingHints = [];
      renderAttach();
      renderHints();
    }
    setStatus('模型思考中…', 'busy');
    if (!cur) {
      cur = createAssistant();
      cur.pending = true;
      cur.body.innerHTML = '<span class="pending-dots"><i></i><i></i><i></i></span>';
      scrollBottom();
    }
    // API 模式：附件随消息走主进程（图片落盘/压缩后按 image_url 发送），不经过网页上传链路
    if (files.length && apiTransportMode) {
      setStatus('处理附件…', 'busy');
      var apiSendP = api.sendMessage(sendText || ' ', draftRequestId, files, attachNote + bubbleText);
      if (apiSendP && typeof apiSendP.then === 'function') {
        apiSendP.then(function (r3) {
          var soft3 = isSoftSendFailure(r3);
          settleDraft(draftRequestId, !(r3 && r3.success === false) || soft3);
          if (r3 && r3.success === false) {
            if (!soft3) appendSystem('消息发送失败：' + (r3.error || 'API 未就绪'));
            setStatus('就绪', 'ready');
            clearPendingBubble();
          }
        }).catch(function (e3) {
          settleDraft(draftRequestId, false);
          appendSystem('消息发送异常：' + ((e3 && e3.message) || '未知错误'));
          setStatus('就绪', 'ready');
          clearPendingBubble();
        });
      }
      return;
    }
    // 先上传附件，再发送消息（8 秒超时兜底，快速失败）
    if (files.length && api.attach) {
      setStatus('上传附件…', 'busy');
      var attachP = api.attach(files);
      // 单文件的 CDP 链路本身可达 ~19.5s（3 轮探测×2.5s + 12s 就绪等待）。
      // 写死 15s 会在"附件其实已注入"时先报失败，用户重试 → 同一文件被传两份。
      var attachTimeoutMs = 20000 + 18000 * files.length;
      var timeoutP = new Promise(function (resolve) {
        setTimeout(function () { resolve({ success: false, uploaded: 0, results: [{ error: '上传超时（' + Math.round(attachTimeoutMs / 1000) + ' 秒无响应）' }] }); }, attachTimeoutMs);
      });
      Promise.race([attachP, timeoutP]).then(function (res) {
        var ok = res && res.uploaded ? res.uploaded : 0;
        if (ok === 0) {
          var detail = '';
          try { detail = (res && res.results && res.results[0] && res.results[0].error) || ''; } catch (e) { /* ignore */ }
          appendSystem('附件上传失败：' + (detail || '当前平台可能不支持自动上传附件'));
          pushHist({ t: 'system', text: '附件上传失败：' + (detail || '当前平台可能不支持自动上传附件') });
          setStatus('就绪', 'ready');
          clearPendingBubble();
          return;
        }
        // 上传成功：延迟发送，给 AI 网页时间把附件与"发送"绑定（否则附件带不上）
        if (api.sendMessage) {
          setStatus('发送中…', 'busy');
          setTimeout(function () {
            var smP = api.sendMessage(sendText || ' ', draftRequestId);
            if (smP && typeof smP.then === 'function') {
              smP.then(function (r2) {
                settleDraft(draftRequestId, !(r2 && r2.success === false));
                if (r2 && r2.success === false) {
                  appendSystem('消息发送失败：' + (r2.error || '网页视图未就绪'));
                  setStatus('就绪', 'ready');
                  clearPendingBubble();
                }
              }).catch(function (e2) {
                settleDraft(draftRequestId, false);
                appendSystem('消息发送异常：' + ((e2 && e2.message) || '未知错误'));
                setStatus('就绪', 'ready');
                clearPendingBubble();
              });
            }
          }, 1500);
        }
      }).catch(function (e) {
        appendSystem('附件上传出错：' + ((e && e.message) || '未知错误'));
        setStatus('就绪', 'ready');
        clearPendingBubble();
      });
    } else if (api.sendMessage) {
      var smP = api.sendMessage(sendText, draftRequestId, undefined, apiTransportMode ? (attachNote + bubbleText) : undefined);
      if (smP && typeof smP.then === 'function') {
        smP.then(function (res) {
          var soft = isSoftSendFailure(res);
          settleDraft(draftRequestId, !(res && res.success === false) || soft);
          if (res && res.success === false) {
            if (!soft) appendSystem('消息发送失败：' + (res.error || '网页视图未就绪'));
            setStatus('就绪', 'ready');
            clearPendingBubble();
          }
        }).catch(function (e) {
          settleDraft(draftRequestId, false);
          appendSystem('消息发送异常：' + ((e && e.message) || '未知错误'));
          setStatus('就绪', 'ready');
          clearPendingBubble();
        });
      }
    }
  }

  // 追加一条系统提示（居中灰色小字，常驻 + 写历史）
  function appendSystem(text) {
    clearEmpty();
    var d = document.createElement('div');
    d.className = 'msg system';
    d.innerHTML = '<div class="sys-text">' + esc(text) + '</div>';
    stream.appendChild(d);
    scrollBottom(true);
  }

  // 瞬时提示：居中轻提示，ttl 后自动淡出移除（不写历史、不常驻）——用于"已增强/请先输入"等一次性反馈
  function appendToast(text, ttl) {
    clearEmpty();
    var d = document.createElement('div');
    d.className = 'msg system toast';
    d.innerHTML = '<div class="sys-text">' + esc(text) + '</div>';
    stream.appendChild(d);
    scrollBottom(true);
    var life = (typeof ttl === 'number' && ttl > 0) ? ttl : 3200;
    setTimeout(function () {
      d.classList.add('out');
      setTimeout(function () { if (d.parentNode) d.parentNode.removeChild(d); }, 420);
    }, life);
  }

  /**
   * 压缩续接提示：压缩会在分享页开新会话，harness 历史为空 → 界面空白。
   *
   * 信号源：压缩段1 通过 sendToChat(..., '压缩-摘要') 投递摘要指令，
   *   bridge 会上报 framework-send(tag='压缩-摘要') → onFrameworkSend 置 compactPending=true。
   *   随后新会话到达、历史为空时据此显示提示。
   * 不能用 localStorage 标记：harness 是 file:// 页面，AI 页面是 https://，两者 localStorage 隔离。
   * 一次性消费 + 2 分钟有效期（防残留导致之后真·新对话误显示）。
   */
  var compactPending = 0; // 压缩开始的时间戳；0 = 无
  // 有效期 10 分钟：压缩链路（摘要生成 + 清 IDB + 刷新 + 等重建 + 分享 + 跳转）
  // 在长对话下可能耗时数分钟，过短会漏报"恰恰最需要提示"的场景。
  var COMPACT_HINT_TTL = 600000;
  function showCompactedHintIfAny() {
    if (!compactPending) return;
    var ts = compactPending;
    compactPending = 0;
    if (Date.now() - ts > COMPACT_HINT_TTL) return;
    appendSystem('上下文已压缩：AI 已携带前情提要无缝续接（原对话保留在网页侧；待发队列 / 目标 / 计划已重置）');
  }

  function stop() {
    // 立即重置本地状态（不等主进程），给用户即时反馈
    markAborted(); // 先清工具计数：否则 setStatus 后按钮仍会因"工具在跑"保持停止态
    setStatus('已停止', 'ready');
    setTimeout(function () {
      if (!isBusy()) setStatus('就绪', 'ready');
    }, 1500);
    cancelGoalNudge();
    // 仅复位流式渲染标记，不清空输入框及暂存附件/提示词（用户可能想停止后修改再发）
    // pendingFiles = [];
    // pendingHints = [];
    // renderAttach();
    // renderHints();
    // 显式复位流式渲染标记：中止后可能不再收到 onAssistantDone（无 final 收尾），
    // 若不复位，下一轮新建气泡会带着旧标记，前缀巧合下吞字
    resetStreamRender();
    var hadGoal = !!(goal && !goal.done);
    // 运行中按停止 = 退出目标（清掉目标条，不留半死状态）；已完成的目标条保留
    if (hadGoal) stopGoal('已停止生成，目标自动推进已一并退出（可 /goal 重新设定）');
    // 清理未完成的助手气泡（含 pending 加载动画 / 流式光标）
    clearPendingBubble();
    // 把所有还处于"运行中"的工具卡片标记为"已停止"
    // （此前只清了 toolRunningCount，没清理 DOM 卡片，导致卡片永远卡在运行中）
    try {
      var runningBadges = stream.querySelectorAll('.tool-badge.run');
      for (var rbi = 0; rbi < runningBadges.length; rbi++) {
        var rb = runningBadges[rbi];
        rb.className = 'tool-badge err';
        rb.textContent = '已停止';
        var rcard = rb.closest ? rb.closest('.tool-card') : rb.parentElement.parentElement;
        if (rcard) {
          var routSec = rcard.querySelector('.out-sec');
          var routPre = rcard.querySelector('.out-pre');
          if (routSec && routPre) {
            routSec.style.display = '';
            routPre.textContent = '(用户手动中止)';
            routPre.classList.add('err');
          }
          rcard.classList.remove('open');
        }
      }
    } catch (_) { /* ignore */ }
    appendSystem('已停止生成');
    // 后台请求停止 AI 页面（若失败向用户显式反馈）
    if (api.stop) {
      try {
        api.stop().then(function (res) {
          if (res && res.success === false && res.error) {
            appendSystem('停止指令异常：' + res.error);
            pushHist({ t: 'system', text: '停止指令异常：' + res.error });
          }
        }).catch(function (err) {
          appendSystem('停止指令发送失败：' + ((err && err.message) || '未知错误'));
          pushHist({ t: 'system', text: '停止指令发送失败' });
        });
      } catch (e) { /* ignore */ }
    }
  }

  sendBtn.addEventListener('click', function () {
    console.log('[harness] send 按钮点击, busy=' + isBusy() + ', api.sendMessage=' + (typeof api.sendMessage));
    if (isBusy()) stop(); else send();
  });
  input.addEventListener('keydown', function (e) {
    // Ctrl/Cmd+Z 撤销增强：把输入框恢复成增强前原文（仅当增强后未被手动编辑过）
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
      if (enhancePrevText != null) { e.preventDefault(); undoEnhance(); return; }
    }
    if (e.key === 'Escape') { hideSlashMenu(); return; }
    if (slashMenu.classList.contains('show')) {
      var items = slashMenu.querySelectorAll('.slash-item');
      if (e.key === 'ArrowDown' && items.length) {
        e.preventDefault();
        slashIndex = (slashIndex + 1) % items.length;
        updateSlashActive();
        return;
      }
      if (e.key === 'ArrowUp' && items.length) {
        e.preventDefault();
        slashIndex = (slashIndex - 1 + items.length) % items.length;
        updateSlashActive();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        if (items[slashIndex]) { e.preventDefault(); items[slashIndex].click(); return; }
        hideSlashMenu(); // 无可选项：收起菜单，走正常发送
      }
    }
    if (e.key === 'ArrowUp' && !e.shiftKey && !e.ctrlKey && !e.altKey && !slashMenu.classList.contains('show')) {
      if (input.selectionStart === 0 && input.selectionEnd === 0 && !input.value.trim()) {
        var allUsers = stream.querySelectorAll('.msg.user');
        if (allUsers.length) {
          e.preventDefault();
          var lastUser = allUsers[allUsers.length - 1];
          var editBtn = lastUser.querySelector('.act-edit');
          if (editBtn) editBtn.click();
          return;
        }
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (isBusy()) { tryEnqueue(); return; } // 生成中：入队，任务结束后自动发送
      send();
    }
  });
  // 输入框高度：自动增高到内容全显示（上限 70vh，超过才滚动）；顶部手柄可手动拖拽加大
  var inputMinH = 84; // 手动拖拽设定的最小高度（发送后复位 84）
  function maxInputHeight() { return Math.max(84, Math.round(window.innerHeight * 0.7)); }
  function autoGrowInput() {
    input.style.height = 'auto';
    var want = Math.max(input.scrollHeight, inputMinH);
    input.style.height = Math.min(want, maxInputHeight()) + 'px';
  }
  (function initComposerResize() {
    var handle = document.getElementById('composer-resize');
    if (!handle) return;
    var dragging = false, startY = 0, startH = 0;
    handle.addEventListener('pointerdown', function (e) {
      dragging = true; startY = e.clientY; startH = input.getBoundingClientRect().height;
      try { handle.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });
    handle.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var delta = startY - e.clientY; // 上拖增大
      var next = Math.max(84, Math.min(startH + delta, maxInputHeight()));
      inputMinH = next;
      input.style.height = next + 'px';
    });
    function endDrag(e) { dragging = false; try { handle.releasePointerCapture(e.pointerId); } catch (_) {} }
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);
  })();
  input.addEventListener('input', function () {
    autoGrowInput();
    // 用户手动编辑：增强撤销点失效（此后 Ctrl+Z 交还原生撤销，不覆盖新输入）
    enhancePrevText = null;
    var v = input.value;
    if (v.length > 0 && v.charAt(v.length - 1) === '/') { openSlashMenu(); return; }
    // 菜单已打开且正在输入过滤词（"/" 后跟非空白字符）
    var m = /(?:^|\s)\/([^\/\s]*)$/.exec(v);
    if (slashMenu.classList.contains('show') && m) { filterSlashMenu(m[1]); return; }
    hideSlashMenu();
  });

  // ===== 附件（图片/文件）=====
  var attachRow = document.getElementById('attach-row');
  var attachBtn = document.getElementById('attach-btn');
  var fileInput = document.getElementById('file-input');
  var dropOverlay = document.getElementById('drop-overlay');
  var composerEl = document.querySelector('.composer');
  var pendingFiles = []; // { name, mime, size, data(base64) }
  // 待发隐藏指令（技能/工具/计划等）：只显示为 chip，发送时作为隐藏文本附加给 AI，不进对话气泡
  var pendingHints = []; // { label, text }

  // 待回填草稿：发送前保存用户原文；投递失败且输入框仍为空时回填，用户已打新内容则不覆盖。
  var pendingDraft = null; // { requestId, text, at }
  var DRAFT_TTL_MS = 150000; // 与投递回执超时同档，过期清理，避免旧草稿回填到新消息

  function newRequestId() {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
    return 'req-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
  }

  // 回执配对 settle：成功清草稿；失败仅在输入框仍为空时回填原文，非空不覆盖。
  function settleDraft(requestId, success) {
    if (!pendingDraft || pendingDraft.requestId !== requestId) return;
    var draft = pendingDraft;
    pendingDraft = null;
    if (success) return;
    if (input && !input.value.trim()) {
      input.value = draft.text;
      inputMinH = 84;
      autoGrowInput();
      input.focus();
    }
  }

  function dropExpiredDraft() {
    if (pendingDraft && Date.now() - pendingDraft.at > DRAFT_TTL_MS) pendingDraft = null;
  }

  /**
   * API 运行时已把用户消息入队后才失败（停止/轮数超限/工具关闭/请求失败）：
   * 这些不是"没发出去"，不能回填草稿，否则重发会重复用户消息、甚至重复执行工具。
   */
  function isSoftSendFailure(res) {
    if (!res || res.success !== false || !res.code) return false;
    return res.code !== 'not_configured' && res.code !== 'empty';
  }

  var hintRow = document.getElementById('hint-row');
  function renderHints() {
    if (!hintRow) return;
    hintRow.innerHTML = '';
    for (var i = 0; i < pendingHints.length; i++) {
      (function (idx) {
        var h = pendingHints[idx];
        var chip = document.createElement('div');
        chip.className = 'hint-chip';
        chip.innerHTML = '<span class="hc-label">' + esc(h.label) + '</span>' +
          '<button class="hc-del" title="移除"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>';
        chip.querySelector('.hc-del').addEventListener('click', function () { pendingHints.splice(idx, 1); renderHints(); });
        hintRow.appendChild(chip);
      })(i);
    }
  }

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function fileIcon(mime) {
    var isImg = (mime || '').indexOf('image/') === 0;
    if (isImg) return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5.5" cy="6.5" r="1.2"/><path d="M2 11l3.5-3 3 2.5L11 8l3 3"/></svg>';
    return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2h4l3 3v9H3V2z"/><path d="M6 7h4M6 10h4"/></svg>';
  }

  function renderAttach() {
    attachRow.innerHTML = '';
    for (var i = 0; i < pendingFiles.length; i++) {
      (function (idx) {
        var f = pendingFiles[idx];
        var chip = document.createElement('div');
        chip.className = 'attach-chip';
        chip.innerHTML = '<span class="ac-icon">' + fileIcon(f.mime) + '</span>' +
          '<span class="ac-name">' + esc(f.name) + '</span>' +
          '<span class="ac-size">' + fmtSize(f.size) + '</span>' +
          '<button class="ac-del" title="移除"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>';
        chip.querySelector('.ac-del').addEventListener('click', function () { pendingFiles.splice(idx, 1); renderAttach(); });
        attachRow.appendChild(chip);
      })(i);
    }
  }

  function readAsBase64(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () {
        var s = String(fr.result || '');
        var comma = s.indexOf(',');
        resolve(comma >= 0 ? s.slice(comma + 1) : s);
      };
      fr.onerror = function () { reject(fr.error); };
      fr.readAsDataURL(file);
    });
  }

  // 明显不被聊天平台接受的文件类型（可执行/二进制库）
  var BLOCKED_EXT = ['.dll', '.exe', '.so', '.dylib', '.bin', '.sys', '.msi', '.bat', '.cmd', '.com', '.scr', '.jar', '.apk', '.o', '.a', '.lib', '.obj', '.class', '.pyc'];
  function isBlocked(name) {
    var lower = (name || '').toLowerCase();
    for (var i = 0; i < BLOCKED_EXT.length; i++) {
      if (lower.slice(-BLOCKED_EXT[i].length) === BLOCKED_EXT[i]) return true;
    }
    return false;
  }

  function addFiles(fileList) {
    var arr = Array.prototype.slice.call(fileList || []);
    if (!arr.length) return;
    // 拦截明显不支持的类型，立即反馈
    var accepted = [];
    for (var ai = 0; ai < arr.length; ai++) {
      if (isBlocked(arr[ai].name)) {
        var bmsg = '已跳过不支持的附件：' + arr[ai].name + '（聊天平台不接受可执行文件/二进制库）';
        appendSystem(bmsg);
        pushHist({ t: 'system', text: bmsg });
      } else {
        accepted.push(arr[ai]);
      }
    }
    arr = accepted;
    if (!arr.length) return;
    var jobs = arr.map(function (file) {
      return readAsBase64(file).then(function (b64) {
        pendingFiles.push({ name: file.name || ('file-' + Date.now()), mime: file.type || 'application/octet-stream', size: file.size || 0, data: b64 });
      }).catch(function () { /* ignore */ });
    });
    Promise.all(jobs).then(function () { renderAttach(); });
  }

  attachBtn.addEventListener('click', function () {
    console.log('[harness] 附件按钮点击');
    try { fileInput.click(); } catch (e) { console.log('[harness] fileInput.click 失败: ' + e.message); }
  });
  fileInput.addEventListener('change', function () { addFiles(fileInput.files); fileInput.value = ''; });

  // 拖拽
  var dragDepth = 0;
  composerEl.addEventListener('dragenter', function (e) { e.preventDefault(); dragDepth++; dropOverlay.classList.add('show'); });
  composerEl.addEventListener('dragover', function (e) { e.preventDefault(); });
  composerEl.addEventListener('dragleave', function (e) { e.preventDefault(); dragDepth--; if (dragDepth <= 0) { dragDepth = 0; dropOverlay.classList.remove('show'); } });
  composerEl.addEventListener('drop', function (e) {
    e.preventDefault(); dragDepth = 0; dropOverlay.classList.remove('show');
    if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
  });

  // 粘贴图片
  input.addEventListener('paste', function (e) {
    var items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    var imgs = [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].kind === 'file') { var f = items[i].getAsFile(); if (f) imgs.push(f); }
    }
    if (imgs.length) { e.preventDefault(); addFiles(imgs); }
  });

  // ===== 斜杠菜单：技能 / 工具 =====
  var slashMenu = document.getElementById('slash-menu');
  var slashData = null;

  var slashQuery = '';
  var slashIndex = 0;

  function slashMatches(keys, q) {
    if (!q) return true;
    return String(keys || '').toLowerCase().indexOf(String(q).toLowerCase()) >= 0;
  }

  function openSlashMenu() {
    slashQuery = '';
    // 先立即渲染（含"操作"项），技能/工具异步补充
    renderSlashMenu(slashData || { skills: [], tools: [] });
    if (slashData || !api.listTools) return;
    api.listTools().then(function (res) {
      if (res && res.success) { slashData = res; renderSlashMenu(res); }
    }).catch(function () { /* ignore */ });
  }

  function hideSlashMenu() { slashMenu.classList.remove('show'); slashQuery = ''; }

  function filterSlashMenu(q) {
    slashQuery = q || '';
    renderSlashMenu(slashData || { skills: [], tools: [] });
  }

  function updateSlashActive() {
    var items = slashMenu.querySelectorAll('.slash-item');
    if (!items.length) return;
    if (slashIndex < 0 || slashIndex >= items.length) slashIndex = 0;
    for (var i = 0; i < items.length; i++) items[i].classList.toggle('active', i === slashIndex);
    try { items[slashIndex].scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ }
  }

  // 菜单条目图标（内联 SVG，风格与 DSH 一致：细线、跟随当前色）
  var SLASH_ICONS = {
    file: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 3.5l-5 5a2 2 0 0 0 2.8 2.8l5-5a3.5 3.5 0 0 0-5-5l-4.5 4.5a5 5 0 0 0 7 7l4-4"/></svg>',
    goal: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="6.2"/><circle cx="8" cy="8" r="3"/><circle cx="8" cy="8" r="0.9" fill="currentColor" stroke="none"/></svg>',
    plan: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 4h10M3 8h10M3 12h6"/></svg>',
    skill: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.5l1.7 4.3 4.4 1.7-4.4 1.7L8 13.5 6.3 9.2 1.9 7.5l4.4-1.7z"/></svg>',
    tool: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4.5L2.5 8l3 3.5M10.5 4.5L13.5 8l-3 3.5"/></svg>'
  };

  function renderSlashMenu(data) {
    var q = slashQuery;
    var html = '';
    var shown = 0;
    // 动作项（版式对齐 DSH：图标 + 中文名 + 英文标识 + 右侧说明）
    var actions = [
      { action: 'attach', icon: SLASH_ICONS.file, name: '文件', alias: 'file', keys: '添加附件 attach 附件 文件 上传 图片 file', desc: '添加文件 / 图片' },
      { action: 'goal', icon: SLASH_ICONS.goal, name: '目标', alias: 'goal', keys: '设定目标 制定目标 目标 goal goalmode 自动推进 多轮', desc: '设置或查看长期任务目标' },
      { action: 'plan', icon: SLASH_ICONS.plan, name: '计划', alias: 'plan', keys: '制定计划 plan 计划 分步 步骤', desc: '进入或退出计划模式' }
    ];
    var acts = [];
    for (var a = 0; a < actions.length; a++) {
      if (slashMatches(actions[a].keys, q)) acts.push(actions[a]);
    }
    if (acts.length) {
      html += '<div class="slash-sec">操作</div>';
      for (var a2 = 0; a2 < acts.length; a2++) {
        var A = acts[a2];
        html += '<div class="slash-item" data-kind="action" data-action="' + A.action + '">' +
          '<span class="si-icon">' + A.icon + '</span>' +
          '<span class="si-name">' + esc(A.name) + '</span>' +
          '<span class="si-alias">' + esc(A.alias) + '</span>' +
          '<span class="si-desc">' + esc(A.desc) + '</span></div>';
        shown++;
      }
    }
    var skills = (data && data.skills) || [];
    var tools = (data && data.tools) || [];
    var sk = [], tl = [];
    for (var i = 0; i < skills.length; i++) {
      if (slashMatches(skills[i].name + ' ' + (skills[i].description || ''), q)) sk.push(skills[i]);
    }
    for (var j = 0; j < tools.length; j++) {
      if (slashMatches(tools[j].name + ' ' + (tools[j].description || ''), q)) tl.push(tools[j]);
    }
    if (sk.length) {
      html += '<div class="slash-sec">技能</div>';
      for (var k = 0; k < sk.length; k++) {
        html += '<div class="slash-item" data-kind="skill" data-name="' + esc(sk[k].name) + '">' +
          '<span class="si-icon">' + SLASH_ICONS.skill + '</span>' +
          '<span class="si-name si-code">' + esc(sk[k].name) + '</span>' +
          '<span class="si-desc">' + esc(sk[k].description || '') + '</span></div>';
        shown++;
      }
    }
    if (tl.length) {
      html += '<div class="slash-sec">工具</div>';
      for (var t = 0; t < tl.length; t++) {
        html += '<div class="slash-item" data-kind="tool" data-name="' + esc(tl[t].name) + '">' +
          '<span class="si-icon">' + SLASH_ICONS.tool + '</span>' +
          '<span class="si-name si-code">' + esc(tl[t].name) + '</span>' +
          '<span class="si-desc">' + esc(tl[t].description || '') + '</span></div>';
        shown++;
      }
    }
    if (!shown) html += '<div class="slash-sec">无匹配项</div>';
    slashMenu.innerHTML = html;
    slashMenu.classList.add('show');
    slashIndex = 0;
    var items = slashMenu.querySelectorAll('.slash-item');
    for (var m = 0; m < items.length; m++) {
      (function (idx) {
        items[idx].addEventListener('mouseenter', function () { slashIndex = idx; updateSlashActive(); });
        items[idx].addEventListener('click', function () {
          var kind = this.getAttribute('data-kind');
          var name = this.getAttribute('data-name');
          var action = this.getAttribute('data-action');
          // 保留 "/" 之前的文本，只把末尾那段 "/..." 替换掉
          var v = input.value;
          var slashAt = v.lastIndexOf('/');
          var prefix = slashAt >= 0 ? v.slice(0, slashAt) : v;
          if (kind === 'action') {
            if (action === 'attach') {
              hideSlashMenu();
              input.value = prefix;
              var fi = document.getElementById('file-input');
              try { if (fi) fi.click(); } catch (e) { /* ignore */ }
              return;
            }
            if (action === 'plan') {
              input.value = prefix;
              // 与 goal 同款：标记为 isPlan，由 send() 走计划模式的显式分支
              pendingHints.push({ label: '计划', text: '', isPlan: true });
              renderHints();
            } else if (action === 'goal') {
              // 和"计划"一样：加一个待发 chip（标记本条消息为目标）
              input.value = prefix;
              pendingHints.push({ label: '目标', text: '', isGoal: true });
              renderHints();
            }
            hideSlashMenu();
            input.focus();
            return;
          }
          // 技能/工具：不进输入框，改为"待发指令 chip"，发送时作为隐藏文本附加
          input.value = prefix;
          var isSkill = (kind === 'skill');
          pendingHints.push({
            label: (isSkill ? '技能: ' : '工具: ') + name,
            text: (isSkill ? '请使用技能：' : '请使用工具：') + name
          });
          renderHints();
          hideSlashMenu();
          input.focus();
        });
      })(m);
    }
    updateSlashActive();
  }
  // 用户手动点过思考块后，不再自动折叠
  document.addEventListener('click', function (e) {
    var th = e.target && e.target.closest && e.target.closest('.think-head');
    if (th && cur) cur.userToggled = true;
  });

  btnWeb.addEventListener('click', function () { if (api.exitToWeb) api.exitToWeb(); });
  var btnClear = document.getElementById('btn-clear');
  if (btnClear) btnClear.addEventListener('click', function () {
    // API 模式：交给主进程建新会话并回发 reset(apiSessionId)，本地先清会让旧会话
    // localStorage 历史被误删（后端虽有快照，但切回时 UI 要重新拉一遍）。
    if (apiTransportMode && api.newConversation) {
      if (apiSessionBusy()) { setStatus('请先停止当前任务再新建对话', 'busy'); return; }
      api.newConversation().catch(function () { /* ignore */ });
      return;
    }
    // 网页模式：本地立刻清干净（不等主进程的 reset 事件，避免"点了没反应"的观感）；
    // 主进程随后也会发 reset —— 那条路是为**壳页面侧栏**的新对话按钮准备的。
    resetConversation();
    // 真正在 AI 网页中开新对话
    if (api.newConversation) api.newConversation().catch(function () { /* ignore */ });
    // 新对话回到首页 → 刷新"需初始化项目"状态
    setTimeout(function () { if (typeof refreshHarnessState === 'function') refreshHarnessState(); }, 800);
  });

  // ===== 设置弹窗（目标/计划的最大迭代次数）=====
  var settingsMask = document.getElementById('settings-mask');
  var smGoalMax = document.getElementById('sm-goal-max');
  function openSettings() {
    if (!settingsMask) return;
    try { if (smGoalMax) smGoalMax.value = String(goalMaxIterations()); } catch (e) { /* ignore */ }
    settingsMask.classList.add('show');
  }
  function closeSettings() { if (settingsMask) settingsMask.classList.remove('show'); }
  var btnSettings = document.getElementById('btn-settings');
  if (btnSettings) btnSettings.addEventListener('click', openSettings);
  var smCancel = document.getElementById('sm-cancel');
  if (smCancel) smCancel.addEventListener('click', closeSettings);
  var smSave = document.getElementById('sm-save');
  if (smSave) smSave.addEventListener('click', function () {
    var v = parseInt((smGoalMax && smGoalMax.value) || '', 10);
    if (!Number.isFinite(v) || v <= 0) { appendSystem('迭代次数需为正整数'); return; }
    try { localStorage.setItem('cuckoo-goal-max-iterations', String(v)); } catch (e) { /* ignore */ }
    if (goal) { goal.maxIterations = v; renderGoalBar(); }
    closeSettings();
    appendSystem('设置已保存：最大迭代次数 = ' + v);
  });
  if (settingsMask) settingsMask.addEventListener('click', function (e) { if (e.target === settingsMask) closeSettings(); });

  // ===== 提示词增强 =====
  var enhanceBtn = document.getElementById('enhance-btn');
  var enhanceToken = 0;          // 在途增强认领令牌：切会话/新对话自增使其作废
  var enhanceInFlight = false;   // 增强进行中（防连点）
  var enhancePrevText = null;    // 增强前的原文（供 Ctrl+Z 撤销）
  var enhConfig = null;          // 当前增强配置（主进程读回）
  var enhanceImages = [];        // 可用背景图（主进程列出）
  // 按钮图标：星形（增强）/ 方块（停止）
  var ENH_STAR_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.5l1.6 4.1 4.4 1.6-4.4 1.6L8 12.9l-1.6-4.1L2 7.2l4.4-1.6z"/><path d="M12.5 11l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z"/></svg>';
  var ENH_STOP_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4.5" y="4.5" width="7" height="7" rx="1.6" fill="currentColor" stroke="none"/></svg>';

  /** 增强中：按配置显示图片背景（image）或科技网格（grid） */
  function applyEnhanceBackdrop(ci, on) {
    if (!ci) return;
    ci.classList.remove('image-bg');
    ci.style.removeProperty('--enh-img');
    if (!on) return;
    if (enhConfig && enhConfig.backgroundStyle === 'image' && enhanceImages.length) {
      var pick = enhConfig.backgroundImage && enhanceImages.indexOf(enhConfig.backgroundImage) >= 0
        ? enhConfig.backgroundImage
        : enhanceImages[Math.floor(Math.random() * enhanceImages.length)];
      // 图片相对 harness.html 所在目录（src/ui/）
      ci.style.setProperty('--enh-img', 'url("enhance-images/' + pick + '")');
      ci.classList.add('image-bg');
    }
  }

  function setEnhanceBtnBusy(b) {
    enhanceInFlight = !!b;
    var ci = document.querySelector('.composer-inner');
    if (enhanceBtn) {
      // 增强中：按钮变"停止"态（可点，用于取消）；不用 disabled（否则无法点停止）
      enhanceBtn.classList.toggle('busy', !!b);
      enhanceBtn.disabled = false;
      enhanceBtn.title = b ? '停止增强' : '增强提示词（Ctrl+E）';
      enhanceBtn.innerHTML = b ? ENH_STOP_SVG : ENH_STAR_SVG;
    }
    // 整个输入框进入"增强中"态（图片或科技网格，由 applyEnhanceBackdrop 决定）
    if (ci) ci.classList.toggle('enhancing', !!b);
    applyEnhanceBackdrop(ci, !!b);
    // 开始增强时迸发粒子
    if (b && enhanceBtn) spawnEnhanceParticles(enhanceBtn);
  }

  /** 停止在途增强：作废令牌 + 通知主进程 abort fetch */
  function cancelEnhance() {
    if (!enhanceInFlight) return;
    enhanceToken++;                 // 作废在途回调
    enhanceInFlight = false;
    setEnhanceBtnBusy(false);
    setStatus('就绪', 'ready');
    try { if (api.cancelEnhance) api.cancelEnhance(); } catch (_) { /* ignore */ }
    appendToast('已停止增强');
  }

  /** 增强启动时的粒子爆发（SVG 特效）：从按钮向外迸射细碎光点 */
  function spawnEnhanceParticles(anchor) {
    try {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      var rect = anchor.getBoundingClientRect();
      var cx = rect.left + rect.width / 2;
      var cy = rect.top + rect.height / 2;
      var NS = 'http://www.w3.org/2000/svg';
      var svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('class', 'enh-burst');
      svg.style.cssText = 'position:fixed;left:' + (cx - 60) + 'px;top:' + (cy - 60) + 'px;width:120px;height:120px;pointer-events:none;z-index:9999;overflow:visible';
      var accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#7b8fff';
      var N = 10;
      for (var i = 0; i < N; i++) {
        var a = (Math.PI * 2 * i) / N + (Math.random() * 0.5 - 0.25);
        var dist = 26 + Math.random() * 22;
        var x2 = 60 + Math.cos(a) * dist;
        var y2 = 60 + Math.sin(a) * dist;
        var line = document.createElementNS(NS, 'line');
        line.setAttribute('x1', 60); line.setAttribute('y1', 60);
        line.setAttribute('x2', x2); line.setAttribute('y2', y2);
        line.setAttribute('stroke', accent);
        line.setAttribute('stroke-width', '1.6');
        line.setAttribute('stroke-linecap', 'round');
        svg.appendChild(line);
        (function (ln, xx, yy) {
          ln.style.transition = 'transform .55s cubic-bezier(.16,1,.3,1), opacity .55s ease';
          requestAnimationFrame(function () {
            ln.style.transform = 'translate(' + (xx - 60) * 0.6 + 'px,' + (yy - 60) * 0.6 + 'px) scale(1.4)';
            ln.style.opacity = '0';
          });
        })(line, x2, y2);
      }
      document.body.appendChild(svg);
      setTimeout(function () { if (svg.parentNode) svg.parentNode.removeChild(svg); }, 640);
    } catch (_) { /* ignore */ }
  }
  function applyEnhancerEnabled() {
    if (!enhanceBtn) return;
    var on = !!(enhConfig && enhConfig.enabled);
    enhanceBtn.style.display = on ? '' : 'none';
  }
  /** 清掉增强撤销状态（切会话/新对话/已撤销时调用，防串台） */
  function hideUndo() {
    enhancePrevText = null;
  }
  /** 收集最近 N 轮历史（供增强上下文） */
  function collectEnhanceHistory() {
    var rounds = (enhConfig && enhConfig.contextRounds) || 0;
    if (rounds <= 0) return [];
    var out = [];
    for (var i = 0; i < history.length; i++) {
      var e = history[i];
      if (!e) continue;
      if (e.t === 'user') out.push({ role: 'user', content: e.text || '' });
      else if (e.t === 'assistant' && e.text) out.push({ role: 'assistant', content: e.text });
    }
    return out.slice(-rounds * 2);
  }
  function runEnhance() {
    if (!enhanceBtn || enhanceInFlight) return;
    if (!enhConfig) { appendToast('增强配置尚未加载，请稍候重试'); return; }
    if (!enhConfig.enabled) { appendToast('提示词增强已关闭（可在"增强设置"里启用）'); return; }
    var text = (input.value || '').trim();
    if (!text) { appendToast('请先输入内容再增强'); return; }
    var myToken = ++enhanceToken;
    var prev = input.value;
    setEnhanceBtnBusy(true);
    setStatus('增强中…', 'busy');
    var hist = collectEnhanceHistory();
    // 函数式延迟调用：api.enhancePrompt 同步抛错也落到 catch，避免按钮永久 busy
    Promise.resolve().then(function () {
      return api.enhancePrompt({ text: text, history: hist });
    }).then(function (r) {
      if (myToken !== enhanceToken) return; // 已切会话/新对话：丢弃
      setEnhanceBtnBusy(false);
      setStatus('就绪', 'ready');
      if (!r || !r.success) {
        // 用户主动取消：不报错（cancelEnhance 已提示"已停止增强"）
        if (r && r.canceled) return;
        appendToast('增强失败：' + ((r && r.error) || '未知错误'), 4000);
        return;
      }
      // 用户等待期间若改了输入框，不覆盖其新输入（防数据丢失）
      if (input.value !== prev) {
        appendToast('增强完成，但你已修改输入框，未自动覆盖（请重新点 ✨ 基于新内容增强）', 4000);
        return;
      }
      // 回填（不发送）；记录原文供撤销
      enhancePrevText = prev;
      input.value = r.text;
      inputMinH = 84;
      autoGrowInput();   // 增强后文字变多 → 重新按内容增高（不滚动）
      input.focus();
      appendToast('✨ 提示词已增强，可 Ctrl+Z 撤销');
    }).catch(function (e) {
      if (myToken !== enhanceToken) return;
      setEnhanceBtnBusy(false);
      setStatus('就绪', 'ready');
      appendToast('增强异常：' + ((e && e.message) || '未知错误'), 4000);
    });
  }
  if (enhanceBtn) enhanceBtn.addEventListener('click', function () {
    if (enhanceInFlight) { cancelEnhance(); return; }
    runEnhance();
  });
  /** 撤销增强：恢复增强前原文（仅当输入框内容仍是增强结果、未被用户改动时） */
  function undoEnhance() {
    if (enhancePrevText == null) return false;
    input.value = enhancePrevText;
    enhancePrevText = null;
    input.style.height = 'auto';
    autoGrowInput();
    input.focus();
    appendToast('已撤销增强');
    return true;
  }

  // ===== 增强设置弹窗（无保存按钮：改动即存 + 全局广播）=====
  var enhMask = document.getElementById('enh-mask');
  var enhEls = {
    enabled: document.getElementById('enh-enabled'),
    apiUrl: document.getElementById('enh-api-url'),
    apiKey: document.getElementById('enh-api-key'),
    model: document.getElementById('enh-model'),
    rounds: document.getElementById('enh-rounds'),
    systemPrompt: document.getElementById('enh-system-prompt'),
    bgImage: document.getElementById('enh-bg-image'),
    bgPreview: document.getElementById('enh-bg-preview')
  };
  // API 连接设置（独立弹窗，按当前窗口 profile 读写）
  var apiMask = document.getElementById('api-mask');
  var apiTransportEls = {
    label: document.getElementById('api-label'),
    baseUrl: document.getElementById('api-base-url'),
    apiKey: document.getElementById('api-transport-key'),
    clearKey: document.getElementById('api-key-clear'),
    keyHint: document.getElementById('api-key-hint'),
    model: document.getElementById('api-transport-model'),
    modelPicker: document.getElementById('api-model-picker'),
    modelTrigger: document.getElementById('api-model-trigger'),
    modelValue: document.getElementById('api-model-value'),
    modelMenu: document.getElementById('api-model-menu'),
    modelSearch: document.getElementById('api-model-search'),
    modelList: document.getElementById('api-model-list'),
    modelStatus: document.getElementById('api-model-status'),
    toolsEnabled: document.getElementById('api-tools-enabled'),
    vision: document.getElementById('api-vision'),
    maxToolRounds: document.getElementById('api-max-tool-rounds'),
    contextWindow: document.getElementById('api-context-window'),
    maxOutput: document.getElementById('api-max-output'),
    reasoning: document.getElementById('api-reasoning-effort'),
    usage: document.getElementById('api-usage-reporting'),
    systemPrompt: document.getElementById('api-system-prompt'),
    hint: document.getElementById('api-settings-hint')
  };
  var apiHasKey = false;
  var apiModelList = [];
  var apiModelFetchSeq = 0;
  var apiModelOpen = false;
  var apiModelDebounce = null;
  // API 多会话：只存元信息，正文仍按需从主进程/本地作用域读
  var apiSessionEls = {
    trigger: document.getElementById('btn-api-sessions'),
    label: document.getElementById('api-session-label'),
    menu: document.getElementById('api-session-menu'),
    list: document.getElementById('api-session-list'),
    empty: document.getElementById('api-session-empty'),
    create: document.getElementById('api-session-new')
  };
  var apiSessionMenuOpen = false;
  var apiSessionList = [];
  var apiSessionSwitchToken = 0;
  if (apiSessionEls.trigger) apiSessionEls.trigger.addEventListener('click', function (ev) {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    setApiSessionMenuOpen(!apiSessionMenuOpen);
  });
  if (apiSessionEls.create) apiSessionEls.create.addEventListener('click', function (ev) {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    if (apiSessionBusy()) return;
    if (api.newConversation) api.newConversation().catch(function () { /* ignore */ });
  });
  if (apiSessionEls.menu) apiSessionEls.menu.addEventListener('click', function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); });
  document.addEventListener('keydown', function (ev) {
    if (apiSessionMenuOpen && ev && ev.key === 'Escape') setApiSessionMenuOpen(false);
  });
  function applyApiVision(on) {
    document.body.classList.toggle('ck-api-vision', !!on);
  }
  function renderApiModelValue() {
    var model = (apiTransportEls.model && apiTransportEls.model.value) || '';
    if (apiTransportEls.modelTrigger) apiTransportEls.modelTrigger.classList.toggle('has-model', !!model);
    if (apiTransportEls.modelValue) apiTransportEls.modelValue.textContent = model || '点击获取模型列表';
    // 不设置 title：下拉展开时原生 tooltip 会盖在搜索框上，遮挡输入。
    if (apiTransportEls.modelPicker) apiTransportEls.modelPicker.removeAttribute('title');
  }
  function setApiModel(model, closeMenu) {
    if (apiTransportEls.model) apiTransportEls.model.value = String(model || '');
    renderApiModelValue();
    if (apiModelOpen) renderApiModelList();
    if (closeMenu) closeApiModelMenu();
  }
  function closeApiModelMenu() {
    apiModelOpen = false;
    if (apiTransportEls.modelPicker) apiTransportEls.modelPicker.classList.remove('open');
    if (apiTransportEls.modelTrigger) apiTransportEls.modelTrigger.setAttribute('aria-expanded', 'false');
    if (apiTransportEls.modelMenu) apiTransportEls.modelMenu.hidden = true;
  }
  function renderApiModelList() {
    if (!apiTransportEls.modelList) return;
    var q = String((apiTransportEls.modelSearch && apiTransportEls.modelSearch.value) || '').trim().toLowerCase();
    var listEl = apiTransportEls.modelList;
    listEl.innerHTML = '';
    var current = (apiTransportEls.model && apiTransportEls.model.value) || '';
    var shown = 0;
    for (var i = 0; i < apiModelList.length; i++) {
      var name = apiModelList[i];
      if (q && name.toLowerCase().indexOf(q) < 0) continue;
      shown++;
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'api-model-item' + (name === current ? ' selected' : '');
      b.textContent = name;
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', name === current ? 'true' : 'false');
      (function (m) {
        b.addEventListener('click', function () { setApiModel(m, true); });
      })(name);
      listEl.appendChild(b);
    }
    if (apiTransportEls.modelStatus) {
      if (!apiModelList.length) apiTransportEls.modelStatus.textContent = (apiTransportEls.modelStatus.textContent || '');
      else if (!shown) apiTransportEls.modelStatus.textContent = '没有匹配的模型';
      else apiTransportEls.modelStatus.textContent = apiModelList.length + ' 个模型，点击选择';
    }
  }
  function openApiModelMenu() {
    if (!apiTransportEls.modelMenu) return;
    apiModelOpen = true;
    if (apiTransportEls.modelPicker) apiTransportEls.modelPicker.classList.add('open');
    if (apiTransportEls.modelTrigger) apiTransportEls.modelTrigger.setAttribute('aria-expanded', 'true');
    apiTransportEls.modelMenu.hidden = false;
    renderApiModelList();
    if (apiTransportEls.modelSearch) {
      apiTransportEls.modelSearch.value = '';
      requestAnimationFrame(function () { try { apiTransportEls.modelSearch.focus(); } catch (_) {} });
    }
    if (!apiModelList.length) refreshApiModels(false);
  }
  function refreshApiModels(force) {
    if (!api.listApiModels || !apiTransportEls.modelStatus) return;
    var baseUrl = (apiTransportEls.baseUrl && apiTransportEls.baseUrl.value.trim()) || '';
    if (!baseUrl) {
      apiTransportEls.modelStatus.textContent = '请先填写 Base URL';
      apiModelList = [];
      renderApiModelList();
      return;
    }
    var seq = ++apiModelFetchSeq;
    apiTransportEls.modelStatus.textContent = '正在获取模型列表…';
    var enteredKey = (apiTransportEls.apiKey && apiTransportEls.apiKey.value.trim()) || '';
    Promise.resolve(api.listApiModels({ baseUrl: baseUrl, apiKey: enteredKey })).then(function (r) {
      if (seq !== apiModelFetchSeq) return;
      if (!r || !r.success) {
        apiModelList = [];
        apiTransportEls.modelStatus.textContent = '获取失败：' + ((r && r.error) || '未知错误');
        renderApiModelList();
        return;
      }
      apiModelList = (r.models || []).slice();
      var currentModel = (apiTransportEls.model && apiTransportEls.model.value.trim()) || '';
      if (!currentModel && apiModelList.length) {
        // 只在原来没有模型时才默认第一项；已手选/已保存的模型即使暂时不在列表里也保留，
        // 避免网关 /models 返回不全时，一打开设置就被悄悄改掉。
        setApiModel(apiModelList[0], false);
      }
      apiTransportEls.modelStatus.textContent = apiModelList.length
        ? (apiModelList.length + ' 个模型，点击选择')
        : '接口未返回模型';
      renderApiModelList();
    }).catch(function (err) {
      if (seq !== apiModelFetchSeq) return;
      apiModelList = [];
      apiTransportEls.modelStatus.textContent = '获取失败：' + ((err && err.message) || '未知错误');
      renderApiModelList();
    });
  }
  function fillApiTransportForm(conn) {
    var t = conn || {};
    apiHasKey = !!t.hasApiKey;
    if (apiTransportEls.label) apiTransportEls.label.value = t.label || '';
    if (apiTransportEls.baseUrl) apiTransportEls.baseUrl.value = t.baseUrl || '';
    if (apiTransportEls.apiKey) {
      apiTransportEls.apiKey.value = '';
      apiTransportEls.apiKey.placeholder = apiHasKey ? '已配置（留空保持不变）' : '本地无鉴权网关可留空';
    }
    if (apiTransportEls.keyHint) {
      apiTransportEls.keyHint.textContent = apiHasKey
        ? '（已加密保存；留空不改变，输入新 Key 可替换）'
        : '（Key 加密存储，不回填到页面）';
    }
    if (apiTransportEls.model) apiTransportEls.model.value = t.model || '';
    renderApiModelValue();
    if (apiTransportEls.toolsEnabled) apiTransportEls.toolsEnabled.checked = t.toolsEnabled !== false;
    if (apiTransportEls.vision) apiTransportEls.vision.checked = t.vision !== false;
    if (apiTransportEls.maxToolRounds) apiTransportEls.maxToolRounds.value = t.maxToolRounds || 64;
    if (apiTransportEls.contextWindow) apiTransportEls.contextWindow.value = t.contextWindow || 131072;
    if (apiTransportEls.maxOutput) apiTransportEls.maxOutput.value = t.maxOutputTokens || 8192;
    if (apiTransportEls.reasoning) apiTransportEls.reasoning.value = t.reasoningEffort || 'auto';
    if (apiTransportEls.usage) apiTransportEls.usage.value = t.usageReporting || 'auto';
    if (apiTransportEls.systemPrompt) apiTransportEls.systemPrompt.value = t.systemPrompt || '';
    applyApiVision(t.vision === true);
  }
  function loadApiTransportForm() {
    if (api.getApiSettings) {
      return Promise.resolve(api.getApiSettings()).then(function (r) {
        if (r && r.success && r.data) fillApiTransportForm(r.data);
      }).catch(function () { /* ignore */ });
    }
    if (!api.getUiPrefs) return Promise.resolve();
    return Promise.resolve(api.getUiPrefs()).then(function (r) {
      if (r && r.success && r.data) fillApiTransportForm((r.data.apiTransport || {}));
    }).catch(function () { /* ignore */ });
  }
  function openApiSettings() {
    closeApiModelMenu();
    if (!apiMask) return;
    apiMask.classList.add('show');
    // 弹窗 display 切换时 Chromium 会把焦点元素卷进视野，导致表单首行被顶出可视区；
    // 每次打开都回到顶部，保证“连接名称/模型”标题可见。
    var body = apiMask.querySelector('.enh-body');
    if (body) {
      body.scrollTop = 0;
      requestAnimationFrame(function () { body.scrollTop = 0; });
    }
    // 先填表单（拿到已保存的 Base URL），再自动拉模型列表；打开即默认第一项。
    loadApiTransportForm().then(function () { refreshApiModels(false); });
  }
  function closeApiSettings() {
    if (!apiMask) return;
    var wasOpen = apiMask.classList.contains('show');
    closeApiModelMenu();
    // 关闭即保存：只写当前窗口 profile，不弹保存按钮。
    if (wasOpen) saveApiTransportForm(true);
    apiMask.classList.remove('show');
  }
  function saveApiTransportForm(silent) {
    if (!api.setApiSettings) return;
    var rounds = parseInt((apiTransportEls.maxToolRounds && apiTransportEls.maxToolRounds.value) || '64', 10);
    if (!Number.isFinite(rounds)) rounds = 64;
    var contextWindow = parseInt((apiTransportEls.contextWindow && apiTransportEls.contextWindow.value) || '131072', 10);
    if (!Number.isFinite(contextWindow)) contextWindow = 131072;
    var maxOutput = parseInt((apiTransportEls.maxOutput && apiTransportEls.maxOutput.value) || '8192', 10);
    if (!Number.isFinite(maxOutput)) maxOutput = 8192;
    var enteredKey = (apiTransportEls.apiKey && apiTransportEls.apiKey.value.trim()) || '';
    var data = {
      label: (apiTransportEls.label && apiTransportEls.label.value.trim()) || '',
      baseUrl: (apiTransportEls.baseUrl && apiTransportEls.baseUrl.value.trim()) || '',
      model: (apiTransportEls.model && apiTransportEls.model.value.trim()) || '',
      toolsEnabled: !!(apiTransportEls.toolsEnabled && apiTransportEls.toolsEnabled.checked),
      vision: !!(apiTransportEls.vision && apiTransportEls.vision.checked),
      maxToolRounds: Math.max(1, Math.min(500, rounds)),
      contextWindow: Math.max(8192, Math.min(2097152, contextWindow)),
      maxOutputTokens: Math.max(256, Math.min(32768, maxOutput)),
      reasoningEffort: (apiTransportEls.reasoning && apiTransportEls.reasoning.value) || 'auto',
      usageReporting: (apiTransportEls.usage && apiTransportEls.usage.value) || 'auto',
      systemPrompt: (apiTransportEls.systemPrompt && apiTransportEls.systemPrompt.value) || ''
    };
    if (enteredKey) data.apiKey = enteredKey;
    return Promise.resolve(api.setApiSettings(data)).then(function (r) {
      if (r && r.success && r.data) {
        fillApiTransportForm(r.data);
        if (apiTransportEls.hint) apiTransportEls.hint.textContent = silent ? '已自动保存 · 只影响当前窗口' : '已保存（只影响当前窗口）';
        if (!silent) appendToast('API 连接设置已保存');
      } else {
        appendToast('API 设置保存失败：' + ((r && r.error) || '未知错误'));
      }
    }).catch(function () {
      appendToast('API 设置保存失败，请检查磁盘权限');
    });
  }
  function clearApiTransportKey() {
    if (!api.setApiSettings) return;
    Promise.resolve(api.setApiSettings({ clearKey: true })).then(function (r) {
      if (r && r.success && r.data) {
        fillApiTransportForm(r.data);
        appendToast('已清除当前窗口的 API Key');
      }
    }).catch(function () {
      appendToast('清除 API Key 失败');
    });
  }
  if (apiTransportEls.clearKey) apiTransportEls.clearKey.addEventListener('click', clearApiTransportKey);
  if (apiTransportEls.modelTrigger) apiTransportEls.modelTrigger.addEventListener('click', function () {
    if (apiModelOpen) closeApiModelMenu();
    else openApiModelMenu();
  });
  if (apiTransportEls.modelSearch) {
    apiTransportEls.modelSearch.addEventListener('input', renderApiModelList);
    apiTransportEls.modelSearch.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeApiModelMenu(); return; }
      if (e.key === 'Enter') {
        var first = apiTransportEls.modelList && apiTransportEls.modelList.querySelector('.api-model-item');
        if (first) { e.preventDefault(); first.click(); }
      }
    });
  }
  if (apiTransportEls.baseUrl) {
    apiTransportEls.baseUrl.addEventListener('change', function () {
      if (apiModelDebounce) clearTimeout(apiModelDebounce);
      apiModelDebounce = setTimeout(function () { refreshApiModels(false); }, 400);
    });
  }
  if (apiMask) apiMask.addEventListener('click', function (e) { if (e.target === apiMask) closeApiSettings(); });
  var apiClose = document.getElementById('api-close');
  if (apiClose) apiClose.addEventListener('click', closeApiSettings);
  document.addEventListener('click', function (e) {
    if (!apiModelOpen || !apiTransportEls.modelPicker) return;
    if (apiTransportEls.modelPicker.contains(e.target)) return;
    closeApiModelMenu();
  });
  // 关闭设置弹窗（Esc / 点遮罩 / 关闭按钮）都走自动保存；不提供底部保存按钮。
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !apiMask || !apiMask.classList.contains('show')) return;
    e.preventDefault();
    closeApiSettings();
  });
  // 拉取可用背景图，填充选择器 + 预览
  function loadEnhanceImages() {
    if (!api.listEnhanceImages) return;
    Promise.resolve(api.listEnhanceImages()).then(function (r) {
      if (r && r.success && Array.isArray(r.images)) {
        enhanceImages = r.images;
        if (enhEls.bgImage) {
          var cur = enhEls.bgImage.value;
          var opts = '<option value="">随机</option>' + enhanceImages.map(function (f) {
            return '<option value="' + esc(f) + '">' + esc(f) + '</option>';
          }).join('');
          enhEls.bgImage.innerHTML = opts;
          if (cur && enhanceImages.indexOf(cur) >= 0) enhEls.bgImage.value = cur;
        }
        renderBgPreview();
      }
    }).catch(function () { /* ignore */ });
  }
  function renderBgPreview() {
    if (!enhEls.bgPreview) return;
    var pick = (enhEls.bgImage && enhEls.bgImage.value) || (enhanceImages[0] || '');
    if (!pick) { enhEls.bgPreview.style.display = 'none'; return; }
    enhEls.bgPreview.style.display = 'block';
    enhEls.bgPreview.style.backgroundImage = 'url("enhance-images/' + pick + '")';
  }
  // full=true：全量填充（打开弹窗/初始加载）；full=false：保存响应/广播回填，跳过正在聚焦的字段（防覆盖在途编辑）
  function fillEnhancerForm(cfg, full) {
    enhConfig = cfg || enhConfig;
    if (!enhConfig) return;
    var ae = document.activeElement;
    function setVal(el, val) {
      if (!el) return;
      if (!full && el === ae) return; // 正在编辑的字段不覆盖
      el.value = val;
    }
    function setChecked(el, val) {
      if (!el) return;
      if (!full && el === ae) return;
      el.checked = val;
    }
    setChecked(enhEls.enabled, !!enhConfig.enabled);
    setVal(enhEls.apiUrl, enhConfig.apiUrl || '');
    setVal(enhEls.apiKey, enhConfig.apiKey || '');
    setVal(enhEls.model, enhConfig.model || '');
    setVal(enhEls.rounds, String(enhConfig.contextRounds != null ? enhConfig.contextRounds : 8));
    setVal(enhEls.systemPrompt, enhConfig.systemPrompt || '');
    // radio 只在 full（打开弹窗/初始加载）时回填；非 full（保存响应/广播）不碰，
    // 否则异步返回的旧值会覆盖用户刚点选的值（点击瞬间被改回）
    if (full) {
      var radios = document.querySelectorAll('input[name="enh-mode"]');
      for (var i = 0; i < radios.length; i++) {
        radios[i].checked = (radios[i].value === (enhConfig.mode || 'gentle'));
      }
      var bgRadios = document.querySelectorAll('input[name="enh-bg-style"]');
      for (var j = 0; j < bgRadios.length; j++) {
        bgRadios[j].checked = (bgRadios[j].value === (enhConfig.backgroundStyle || 'grid'));
      }
    }
    setVal(enhEls.bgImage, enhConfig.backgroundImage || '');
    renderBgPreview();
    applyEnhancerEnabled();
  }
  /** 收集表单 → 保存（即时生效，无保存按钮） */
  function saveEnhancerForm() {
    if (!api.setEnhancerConfig) return;
    var mode = 'gentle';
    var radios = document.querySelectorAll('input[name="enh-mode"]');
    for (var i = 0; i < radios.length; i++) if (radios[i].checked) mode = radios[i].value;
    var bgStyle = 'grid';
    var bgRadios = document.querySelectorAll('input[name="enh-bg-style"]');
    for (var bi = 0; bi < bgRadios.length; bi++) if (bgRadios[bi].checked) bgStyle = bgRadios[bi].value;
    var cfg = {
      enabled: !!(enhEls.enabled && enhEls.enabled.checked),
      apiUrl: (enhEls.apiUrl && enhEls.apiUrl.value.trim()) || '',
      apiKey: (enhEls.apiKey && enhEls.apiKey.value.trim()) || '',
      model: (enhEls.model && enhEls.model.value.trim()) || '',
      contextRounds: parseInt((enhEls.rounds && enhEls.rounds.value) || '8', 10),
      mode: mode,
      systemPrompt: (enhEls.systemPrompt && enhEls.systemPrompt.value) || '',
      backgroundStyle: bgStyle,
      backgroundImage: (enhEls.bgImage && enhEls.bgImage.value) || ''
    };
    if (!Number.isFinite(cfg.contextRounds) || cfg.contextRounds < 0) cfg.contextRounds = 8;
    Promise.resolve(api.setEnhancerConfig(cfg)).then(function (r) {
      if (r && r.success && r.config) fillEnhancerForm(r.config, false);
    }).catch(function () { /* ignore */ });
  }
  function openEnhSettings() {
    if (!enhMask) return;
    if (api.getEnhancerConfig) {
      Promise.resolve(api.getEnhancerConfig()).then(function (r) {
        if (r && r.success && r.config) fillEnhancerForm(r.config, true);
      }).catch(function () { /* ignore */ });
    }
    loadApiTransportForm();
    enhMask.classList.add('show');
  }
  function closeEnhSettings() { if (enhMask) enhMask.classList.remove('show'); }
  var btnEnhSettings = document.getElementById('btn-enh-settings');
  if (btnEnhSettings) btnEnhSettings.addEventListener('click', openEnhSettings);
  var btnApiSettings = document.getElementById('btn-api-settings');
  if (btnApiSettings) btnApiSettings.addEventListener('click', openApiSettings);
  var enhClose = document.getElementById('enh-close');
  if (enhClose) enhClose.addEventListener('click', closeEnhSettings);
  if (enhMask) enhMask.addEventListener('click', function (e) { if (e.target === enhMask) closeEnhSettings(); });
  // 表单改动即存：change（checkbox/radio/下拉）+ blur 捕获（文本框失焦/关弹窗前兜底）
  var enhBody = enhMask ? enhMask.querySelector('.enh-body') : null;
  if (enhBody) {
    enhBody.addEventListener('change', function () { renderBgPreview(); saveEnhancerForm(); });
    enhBody.addEventListener('blur', saveEnhancerForm, true);
  }
  // 其他窗口改动 → 同步本窗口（不全量覆盖正在编辑的字段）
  if (api.onEnhancerConfig) {
    api.onEnhancerConfig(function (cfg) { fillEnhancerForm(cfg, false); });
  }
  // 初始加载配置
  loadEnhanceImages();
  if (api.getEnhancerConfig) {
    Promise.resolve(api.getEnhancerConfig()).then(function (r) {
      if (r && r.success && r.config) fillEnhancerForm(r.config, true);
    }).catch(function () { /* ignore */ });
  }

  // Ctrl+E 触发增强
  document.addEventListener('keydown', function (e) {
    if (e.ctrlKey && !e.shiftKey && (e.key === 'e' || e.key === 'E')) {
      e.preventDefault();
      runEnhance();
    }
  });

  // Ctrl+R 重载页面（加载最新 HTML）
  document.addEventListener('keydown', function (e) {
    if (e.ctrlKey && !e.shiftKey && (e.key === 'r' || e.key === 'R')) {
      e.preventDefault();
      location.reload();
    }
  });

  scrollBtn = document.getElementById('scroll-bottom');
  if (scrollBtn) {
    // 阻止「点按钮 → 按钮获得焦点 → 父容器 :focus-within → 输入框边框变蓝」的误触。
    // 在 pointerdown 阶段拦截默认聚焦行为；click 仍正常触发（不 preventDefault click）。
    scrollBtn.addEventListener('pointerdown', function (e) { e.preventDefault(); });
    scrollBtn.addEventListener('click', function () {
      pinBottom = true;
      updateScrollBtn();
      // 流式/工具运行中：贴底 rAF（scrollBottom）每帧都在写 scrollTop，与平滑动画抢写会抖动。
      // 此时沿用原有的瞬移 + settle 兜底（与改动前完全一致，零回归风险）。
      if (isBusy()) {
        settleScrollBottom(true);
        _lastScrollTop = stream.scrollTop;
        return;
      }
      // 空闲态：复用导航 hover 的平滑滚动实现（rAF 逐帧缓动，不依赖 scrollend）。
      // 先中止可能在跑的 settle 重试循环，避免它把 scrollTop 又拉回与动画互相覆写。
      _settleGen++;
      if (_settleTimer) { clearTimeout(_settleTimer); _settleTimer = null; }
      if (_settleCleanup) { try { _settleCleanup(); } catch (_) {} _settleCleanup = null; }
      resetExpectVars();
      suppressPin = false;
      smoothScrollToBottom(stream, 220);
    });
  }
  // 记录上一次已知的 scrollTop，用于区分"用户主动上滚"与"内容增长导致的被动 scroll"。
  // 背景：流式输出每帧都在追加内容 → scrollHeight 变高 → 浏览器派发 scroll 事件（scrollTop 不变）。
  // 原实现无条件 pinBottom = isNearBottom()，此时距离底部自然变大 → 把"跟随底部"状态自己踩掉，
  // 导致切回窗口时 focus 里的 if (pinBottom) 不成立、不滚底（用户实测：AI 生成中切走再切回不触底）。
  _lastScrollTop = stream.scrollTop; // 初始化（声明已提到 pinBottom 附近）
  stream.addEventListener('scroll', function () {
    scheduleConvNavActive(); // rAF 节流：每帧最多重算一次
    if (suppressPin) { _lastScrollTop = stream.scrollTop; return; }
    // 关键判据：scrollTop 变小 = 用户真的往上滚了（内容增长不会让 scrollTop 变小）
    //   - scrollTop 变小 → 用户主动离开底部 → pinBottom = false
    //   - scrollTop 不变或变大 → 内容增长 / 自动贴底的被动 scroll → 保持 pinBottom 原值
    var cur = stream.scrollTop;
    if (cur < _lastScrollTop - 1) {
      pinBottom = false;
    } else if (isNearBottom()) {
      // 用户主动滚回底部附近（含点击回到底部按钮、滚轮下滚）→ 恢复跟随
      pinBottom = true;
      syncConvNavBottom();
    }
    // 注：cur > _lastScrollTop 且不在底部附近 → 可能是"内容变矮导致 clamp"或"用户中途停顿"，
    // 此时既不设 true 也不设 false，保留原状态，避免抖动。
    _lastScrollTop = cur;
    updateScrollBtn();
  });

  // 响应式贴底：窗口尺寸变化（如主进程从 0 撑大、最大化、分屏调整）若处于跟随底部状态，则紧贴底部
  window.addEventListener('resize', function () {
    if (!pinBottom) return;
    // 页面隐藏时 rAF 不触发：若不兜底，suppressPin 会永久卡在 true，
    // 之后所有 scroll 事件都被 suppressPin 短路，滚底状态彻底不更新（实测踩过）。
    if (document.hidden) {
      stream.scrollTop = stream.scrollHeight;
      _lastScrollTop = stream.scrollTop;
      updateScrollBtn();
      return;
    }
    suppressPin = true;
    requestAnimationFrame(function () {
      stream.scrollTop = stream.scrollHeight;
      _lastScrollTop = stream.scrollTop;
      suppressPin = false;
      updateScrollBtn();
    });
  });

  // 窗口切回聚焦：从后台切回若处于跟随底部状态，对齐底部。
  // 注：pinBottom 现在由 scroll 事件的"scrollTop 是否变小"判据维护，
  // 内容增长期间不会被踩成 false，所以这里 if (pinBottom) 能正确触发。
  window.addEventListener('focus', function () {
    if (pinBottom) {
      stream.scrollTop = stream.scrollHeight;
      _lastScrollTop = stream.scrollTop;
      updateScrollBtn();
    }
  });

  try { EMPTY_HTML = stream.innerHTML; } catch (e) { /* ignore */ }
  loadPendingTruncate();  // 截断中途重载：恢复待迁移状态
  loadHist();
  restoreHist();
  settleScrollBottom(true);
  loadGoalState();
  renderGoalBar();
  loadPlanState();
  renderPlanBar();
  input.focus();

  // 测试钩子（仅探针使用，不影响运行时行为）
  window.__ckHarnessTest = {
    tryParseTodoJson: tryParseTodoJson,
    asksForUserInput: asksForUserInput,
    planState: function () { return planState; },
    sendQueue: function () { return sendQueue; },
    enqueue: function (text) { sendQueue.push({ text: text, files: [], hints: [] }); renderSendQueue(); },
    exportState: exportHarnessState,
    importState: importHarnessState,
    // 诊断：暴露当前会话 ID 与历史长度，排查"历史存到错误 key"问题
    state: function () { return { sid: currentSessionId, histLen: history.length, histKey: histKey() }; },
    // 诊断：滚动状态机内部变量（排查 settle 卡住）
    scrollState: function () { return { pinBottom: pinBottom, suppressPin: suppressPin, settleGen: _settleGen }; },
    // 自动化测试：在隔离的测试卡上复现折叠/展开，不参与正常交互
    collapse: function (el, cls, ms) { toggleDetail(el, cls, ms); },
    collapseAnchor: function (el) { return captureCollapseAnchor(el); }
  };

  // ===== 窗口组切换状态迁移（历史 + 待发队列）=====
  /** 导出当前 harness 状态（主进程切换时调用，供目标窗口重建） */
  function exportHarnessState() {
    // 直接返回引用：exportStateReply 经 ipcRenderer.send 会做结构化克隆，无需预先 JSON 深拷贝（大历史省一次拷贝）
    // goal / planState / planTodos：会话隔离态，目标窗口是新分享会话（新 sid），不显式携带就会丢
    return {
      history: history,
      sendQueue: sendQueue,
      goal: goal,
      goalNoProgress: goalNoProgress,
      planState: planState,
      planTodos: planBySession[scopedSessionKey()] || [],
    };
  }
  if (api.onExportStateReq) {
    api.onExportStateReq(function (data) {
      try { api.exportStateReply((data && data.reqId) || '', exportHarnessState()); } catch (e) { /* ignore */ }
    });
  }

  // 切换迁移：源状态暂存（目标窗口 session 可能尚未确定，等 onSessionChanged 稳定后再应用）
  var _pendingImportState = null;
  function applyImportState(data) {
    if (!data) return;
    // 1) 历史：覆盖本页并渲染（目标窗口是新会话，通常为空）
    if (Array.isArray(data.history) && data.history.length) {
      history = data.history;
      saveHist();
      stream.innerHTML = '';
      cur = null;
      restoreHist();
      settleScrollBottom(true);
    }
    // 2) 待发队列：恢复到输入区
    if (Array.isArray(data.sendQueue) && data.sendQueue.length) {
      sendQueue = data.sendQueue;
      renderSendQueue();
    }
    // 3) 目标：恢复目标条（会话已确定，直接覆盖本会话）
    if (data.goal) {
      goal = data.goal;
      if (typeof goal.elapsed !== 'number') goal.elapsed = 0;
      if (!goal.done && !goal.paused && !goal.startedAt) goal.startedAt = Date.now();
      saveGoalState();
      renderGoalBar();
    }
    if (typeof data.goalNoProgress === 'number') goalNoProgress = data.goalNoProgress;
    // 4) 计划模式 + 步骤：恢复计划面板（会话已确定，直接覆盖本会话）
    //    phase 校验对齐 loadPlanState：缺 phase 视为无效
    if (data.planState && data.planState.phase) {
      planState = data.planState;
      if (typeof planState.elapsed !== 'number') planState.elapsed = 0;
      if (planState.phase === 'exec' && !planState.startedAt) planState.startedAt = Date.now();
      if (typeof planState.noProgress !== 'number') planState.noProgress = 0;
      if (typeof planState.round !== 'number') planState.round = 0;
      savePlanState();
    }
    if (Array.isArray(data.planTodos)) planBySession[scopedSessionKey()] = data.planTodos;
    if ((data.planState && data.planState.phase) || Array.isArray(data.planTodos)) {
      renderPlan(planBySession[scopedSessionKey()] || []);
      renderPlanBar();
    }
  }
  /** 导入源窗口状态（切换后目标窗口调用）。
   *  若当前 session 未确定（空 sid），暂存到 onSessionChanged 再应用——
   *  否则历史会存到空 key，被随后的 loadHist 覆盖丢失。 */
  function importHarnessState(data) {
    if (!data) return;
    if (!currentSessionId) { _pendingImportState = data; return; }
    applyImportState(data);
  }
  if (api.onImportState) {
    api.onImportState(function (data) { try { importHarnessState(data); } catch (e) { /* ignore */ } });
  }

  // ===== 首次对话需选择项目目录 =====
  var initBtn = document.getElementById('init-project-btn');
  var composerInner = document.querySelector('.composer-inner');
  var composerHint = document.querySelector('.composer-hint');
  function applyHarnessState(st) {
    var needInit = !!(st && st.needInit);
    if (initBtn) initBtn.style.display = needInit ? 'block' : 'none';
    if (composerInner) composerInner.style.display = needInit ? 'none' : '';
    if (composerHint) composerHint.style.display = needInit ? 'none' : '';
  }
  function refreshHarnessState() {
    if (!api.getState) return;
    api.getState().then(applyHarnessState).catch(function () { /* ignore */ });
  }
  if (api.onState) api.onState(applyHarnessState);
  refreshHarnessState();
  if (initBtn) initBtn.addEventListener('click', function () {
    if (!api.initProject) return;
    initBtn.disabled = true;
    var old = initBtn.textContent;
    initBtn.textContent = '初始化中…';
    api.initProject().then(function () {
      initBtn.textContent = old;
      initBtn.disabled = false;
      refreshHarnessState();
    }).catch(function () {
      initBtn.textContent = old;
      initBtn.disabled = false;
    });
  });

  if (api.ready) api.ready();

  // ===== 主题：跟随 Cuckoo 主题系统（写 --ck-* + body[data-ck-dark]）=====
  (function () {
    if (typeof api.onThemeChanged !== 'function') return;
    var applied = [];
    function applyTheme(snap) {
      if (!snap || !snap.active) return;
      var scheme = snap.active.colorScheme;
      document.documentElement.style.colorScheme = scheme;
      if (scheme === 'dark') document.body.setAttribute('data-ck-dark', '');
      else document.body.removeAttribute('data-ck-dark');
      for (var i = 0; i < applied.length; i++) document.documentElement.style.removeProperty(applied[i]);
      applied = [];
      var tokens = snap.active.tokens || {};
      for (var name in tokens) {
        if (Object.prototype.hasOwnProperty.call(tokens, name)) {
          document.documentElement.style.setProperty(name, tokens[name]);
          applied.push(name);
        }
      }
    }
    api.onThemeChanged(applyTheme);
    if (typeof api.themeGet === 'function') {
      api.themeGet().then(function (r) { if (r && r.success && r.snapshot) applyTheme(r.snapshot); }).catch(function () {});
    }
    if (typeof api.themeSubscribe === 'function') api.themeSubscribe().catch(function () {});

    // 插件注入的 CSS（壁纸/字体等）：harness 也是 Cuckoo 界面，一起跟随
    function applyPluginStyle(pluginId, css) {
      if (!pluginId || typeof css !== 'string') return;
      var tag = document.querySelector('style[data-plugin-style="' + pluginId + '"]');
      if (!tag) { tag = document.createElement('style'); tag.setAttribute('data-plugin-style', pluginId); document.head.appendChild(tag); }
      tag.textContent = css;
    }
    if (typeof api.onPluginStyle === 'function') api.onPluginStyle(function (m) { if (m) applyPluginStyle(m.pluginId, m.css); });
    // 拉取已缓存的插件 CSS（harness 懒加载，插件加载时可能还没进纯净模式）
    if (typeof api.listPluginStyles === 'function') {
      api.listPluginStyles().then(function (r) { if (r && r.success && r.styles) { for (var i = 0; i < r.styles.length; i++) { try { applyPluginStyle(r.styles[i].pluginId, r.styles[i].css); } catch (e) {} } } }).catch(function () {});
    }
    if (typeof api.onPluginStyleRemove === 'function') api.onPluginStyleRemove(function (m) {
      if (!m || !m.pluginId) return;
      var tag = document.querySelector('style[data-plugin-style="' + m.pluginId + '"]');
      if (tag && tag.parentNode) tag.parentNode.removeChild(tag);
    });

    // 插件背景图（基座对齐：background-position 补偿 offsetX/offsetY）
    function applyBackground(data) {
      var tag = document.getElementById('ck-harness-bg');
      if (!data || !data.url) { if (tag) tag.remove(); return; }
      if (!tag) { tag = document.createElement('style'); tag.id = 'ck-harness-bg'; document.head.appendChild(tag); }
      var overlay = data.overlay || 'rgba(10,12,20,0.5)';
      var ox = data.offsetX || 0, oy = data.offsetY || 0;
      var w = data.winW || window.innerWidth, h = data.winH || window.innerHeight;
      // 锚定窗口左上角：图铺窗口尺寸，harness 偏移 (-ox,-oy)；铺在 html/body 保证填满视口
      tag.textContent = 'html, body { background: linear-gradient(' + overlay + ',' + overlay + '), url(' + data.url + ') no-repeat fixed !important;' +
        'background-size: auto, ' + w + 'px ' + h + 'px !important;' +
        'background-position: 0 0, -' + ox + 'px -' + oy + 'px !important; }';
    }
    if (typeof api.onHarnessBackground === 'function') api.onHarnessBackground(applyBackground);
    // 拉取已缓存的背景（harness 懒加载，插件设背景时可能还没进纯净模式）
    if (typeof api.getHarnessBackground === 'function') {
      api.getHarnessBackground().then(function (r) { if (r && r.success && r.background) applyBackground({ url: r.background.url, overlay: r.background.overlay, offsetX: r.offsetX, offsetY: r.offsetY, winW: r.winW, winH: r.winH }); }).catch(function () {});
    }
  })();

  // ===== 全局统一自定义 Tooltip 引擎（统一接管所有原生 title） =====
  (function initHarnessTooltip() {
    var tipEl = null;
    var activeTarget = null;
    var showTimer = 0;
    var lastHideTime = 0;

    function ensureTooltipEl() {
      if (!tipEl) {
        tipEl = document.getElementById('ck-tooltip');
        if (!tipEl) {
          tipEl = document.createElement('div');
          tipEl.id = 'ck-tooltip';
          tipEl.className = 'ck-tooltip';
          tipEl.setAttribute('role', 'tooltip');
          document.body.appendChild(tipEl);
        }
      }
      return tipEl;
    }

    function renderTooltipContent(container, text) {
      container.innerHTML = '';
      var m = text.match(/^(.*?)(?:\s*\((Ctrl|Shift|Alt|Cmd|Meta|Enter|Esc|Tab|F\d+)[^)]*\))$/i);
      if (m && m[1]) {
        var labelSpan = document.createElement('span');
        labelSpan.textContent = m[1].trim();
        container.appendChild(labelSpan);

        var kbd = document.createElement('span');
        kbd.className = 'ck-tooltip-kbd';
        kbd.textContent = text.slice(m[1].length).replace(/^\s*\(/, '').replace(/\)$/, '');
        container.appendChild(kbd);
      } else {
        container.textContent = text;
      }
    }

    function positionTooltip(el, tip) {
      var rect = el.getBoundingClientRect();
      tip.style.left = '0px';
      tip.style.top = '0px';
      tip.classList.add('measuring');

      var tipW = tip.offsetWidth;
      var tipH = tip.offsetHeight;
      tip.classList.remove('measuring');

      var gap = 6;
      var left, top;

      // 右侧空间不足（如右侧对话导航）→ 放到元素左侧并垂直居中，避免遮挡元素本身
      if (rect.right + gap + tipW > window.innerWidth - 8) {
        left = rect.left - tipW - gap;
        top = rect.top + (rect.height - tipH) / 2;
      } else {
        left = rect.left + (rect.width - tipW) / 2;
        top = rect.bottom + gap;
        // 下方空间不足且上方放得下时，翻转到上方
        if (top + tipH > window.innerHeight - 8 && rect.top - tipH - gap >= 8) {
          top = rect.top - tipH - gap;
        }
      }

      // 边界保护
      if (left < 8) left = 8;
      if (top < 8) top = 8;
      if (top + tipH > window.innerHeight - 8) top = window.innerHeight - 8 - tipH;

      tip.style.left = Math.round(left) + 'px';
      tip.style.top = Math.round(top) + 'px';
    }

    function showTooltip(el, text) {
      var tip = ensureTooltipEl();
      renderTooltipContent(tip, text);
      positionTooltip(el, tip);
      tip.classList.add('show');
    }

    function hideTooltip() {
      if (showTimer) {
        clearTimeout(showTimer);
        showTimer = 0;
      }
      activeTarget = null;
      if (tipEl && tipEl.classList.contains('show')) {
        tipEl.classList.remove('show');
        lastHideTime = Date.now();
      }
    }

    /** 元素（或其后代）内容是否被裁剪（显示不全） */
    function isClipped(el) {
      var nodes = [el].concat(Array.prototype.slice.call(el.querySelectorAll('*')));
      for (var i = 0; i < nodes.length; i++) {
        var h = nodes[i];
        if (h.clientWidth === 0 && h.clientHeight === 0) continue;
        if (h.scrollWidth > h.clientWidth + 1 || h.scrollHeight > h.clientHeight + 1) return true;
      }
      return false;
    }
    /** 元素是否无可视文字（纯图标按钮）—— 此时 title 是唯一说明，应展示 */
    function isIconLike(el) {
      return (el.textContent || '').trim().length <= 2;
    }

    function handlePointerOver(e) {
      var target = e.target;
      if (!target || !target.closest) return;

      var el = target.closest('[title], [data-tooltip], [data-ck-title]');
      if (!el) {
        if (activeTarget && !activeTarget.contains(target)) {
          hideTooltip();
        }
        return;
      }

      // 原生 title 转存为 data-ck-title 并移除，杜绝系统原生提示框
      var rawTitle = el.getAttribute('title');
      if (rawTitle) {
        el.setAttribute('data-ck-title', rawTitle);
        el.removeAttribute('title');
      }

      // 同一元素内移动 → 直接返回，避免重复跑 isClipped（O(N) 遍历子元素）
      if (activeTarget === el) return;

      // data-tooltip：显式声明，总是展示；原生 title：纯图标或无裁剪时按需展示
      var text = (el.getAttribute('data-tooltip') || '').trim();
      if (!text) {
        var implicit = (el.getAttribute('data-ck-title') || '').trim();
        if (implicit && (isIconLike(el) || isClipped(el))) text = implicit;
      }
      if (!text) {
        hideTooltip();
        return;
      }

      if (showTimer) clearTimeout(showTimer);
      activeTarget = el;

      var isWarm = (Date.now() - lastHideTime < 300);
      var delay = isWarm ? 20 : 120;

      showTimer = setTimeout(function () {
        if (activeTarget === el && el.isConnected) {
          showTooltip(el, text);
        }
      }, delay);
    }

    function handlePointerOut(e) {
      if (!activeTarget) return;
      var related = e.relatedTarget;
      if (related && activeTarget.contains(related)) {
        return;
      }
      hideTooltip();
    }

    try {
      document.addEventListener('pointerover', handlePointerOver, true);
      document.addEventListener('pointerout', handlePointerOut, true);
      document.addEventListener('pointerdown', hideTooltip, true);
      // 滚动时隐藏 tooltip（避免错位）；但右侧对话导航是 fixed 定位，滚动不影响它，
      // 且生成中 scrollBottom 会频繁触发 scroll——若一并隐藏，导航 tooltip 一显示就被打断。
      window.addEventListener('scroll', function (e) {
        // 导航自身内部滚动（.conv-nav 是独立滚动容器）→ 必须隐藏，否则 tooltip 错位。
        // 注意：scroll 不冒泡，但 capture 阶段可捕获任意滚动容器的 scroll，target 即滚动元素。
        var t = e && e.target;
        if (t && t.closest && t.closest('.conv-nav')) { hideTooltip(); return; }
        // 正文滚动而 tooltip 挂在导航上时保持显示：生成中 scrollBottom 会频繁触发 scroll，
        // 否则导航 tooltip 一显示就被打断。
        if (activeTarget && activeTarget.closest && activeTarget.closest('.conv-nav')) return;
        hideTooltip();
      }, true);
      window.addEventListener('blur', hideTooltip);
      window.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') hideTooltip();
      });
    } catch (_) {}
  })();
})();
