/**
 * Cuckoo Code preload 入口
 * 原 preload.js 的全部逻辑拆分为本目录下的模块，此处负责组装与初始化，
 * 初始化时序与原文件保持一致。
 */
import './console-filter-install.js';

console.log('[Cuckoo Code] Preload script 开始执行');

// 暴露 electronAPI 到渲染进程（contextBridge + window 兜底）
import './api.js';

import { createRequire } from 'node:module';
import * as ui from '../overlay/panel.js';
import * as projectDir from '../overlay/project-dir.js';
import { bindEvents, refreshTokenForCurrentSession, setIsSubagentWindow, getAutoCompactConfig, applyAutoCompactConfig, triggerCompaction } from '../overlay/events.js';
import * as chatInput from '../overlay/chat-input.js';
import * as settingsPanel from '../overlay/panels/settings.js';
import { wireEvents } from '../overlay/events.js';
import { getProviderByUrl } from '../providers/registry.js';
import { startInterceptObserver, onInterceptedResponse, onTaskIdle, onStream, onToolCall, setSuppressAiNotification } from './intercept/observer.js';
import { prepareSwitchShare, prepareTruncate, runCompaction, checkPendingCompact, checkPendingInit, checkPendingSwitchShare, checkPendingTruncate } from './compaction.js';
import { startRetryEngine } from './loop/retry.js';
import { startSessionWatcher, startWatchdog, checkSessionChange } from './loop/watchdog.js';
import { initSubagentIfNeeded } from './subagent.js';
import { initHarnessBridge } from './harness-bridge.js';
import { initProbeIfNeeded } from './probe.js';
import { initRemoteBridge } from './remote-bridge.js';
import { initPlugins, bindPluginReload } from './plugin-system.js';
import { buildUserAgentDataFix } from '../infra/user-agent.js';
import { isAuthPage } from './auth-page.js';
import { startScrollFollow, resetScrollFollow } from './scroll-follow.js';

const require = createRequire(import.meta.url);
const { webFrame, ipcRenderer } = require('electron');

// ========== 平台识别 ==========
// 在 init 之前先判断当前平台，决定走"网络拦截"还是"DOM 抓取"模式
const currentProvider = getProviderByUrl(window.location.href);
const useIntercept = !!(currentProvider && currentProvider.useIntercept);
console.log('[Cuckoo Code] 平台=' + (currentProvider ? currentProvider.id : 'unknown') +
  ', 模式=' + (useIntercept ? '网络拦截' : 'DOM 抓取'));

// ========== 主世界指纹修正（所有平台，最早注入）==========
// Google OAuth 会检测 navigator.userAgentData / navigator.webdriver 等指纹，
// 判定"内嵌浏览器不安全"而拒绝登录。必须在页面脚本之前注入到主世界修正。
try {
  webFrame.executeJavaScript(buildUserAgentDataFix()).then(
    () => console.log('[Cuckoo Code] 主世界指纹修正已注入'),
    (err: any) => console.warn('[Cuckoo Code] 主世界指纹修正注入失败:', err && err.message)
  );
} catch (err) {
  console.warn('[Cuckoo Code] 主世界指纹修正异常:', err);
}

// ========== 主世界注入（拦截模式）==========
// 必须在页面脚本执行前把 hook 注入到主世界，才能覆盖到 window.fetch / XHR。
// preload 早于页面脚本执行，此处的 executeJavaScript 落在主世界。
//
// 注意：登录/OAuth 页必须跳过。不能只靠 init() 里的守卫——
// init() 只负责 overlay，hook 在这里的模块顶层执行，漏加守卫就会把
// fetch/XHR hook 注进登录页（平台风控最敏感的位置）。
let providerHookInjected = false;
function injectProviderHook(): void {
  if (providerHookInjected) return;
  const provider = getProviderByUrl(window.location.href);
  if (!provider || !provider.useIntercept) return;
  if (isAuthPage(window.location.href)) return;
  providerHookInjected = true;
  try {
    if (typeof provider.getHookSource === 'function') {
      webFrame.executeJavaScript(provider.getHookSource()).then(
        () => console.log('[Cuckoo Code] 主世界拦截器注入成功 (' + provider.id + ')'),
        (err: any) => {
          providerHookInjected = false;
          console.error('[Cuckoo Code] 主世界拦截器注入失败:', err && err.message);
        }
      );
    } else {
      providerHookInjected = false;
      console.warn('[Cuckoo Code] 平台 ' + provider.id + ' 未提供 getHookSource()');
    }
  } catch (err) {
    providerHookInjected = false;
    console.error('[Cuckoo Code] 加载拦截器失败:', err);
  }
}
injectProviderHook();

// 注册主进程消息监听（与原 preload.js 顶层注册时机一致）
chatInput.registerIpcListeners();

// ========== 插件"网页注入脚本"（scripts/*.js，按 URL 匹配注入主世界）==========
// 与平台 provider 的 hook 相互独立：这里注入的是"页面增强/优化"脚本，
// 因此可作用于内置平台（如 DeepSeek），不受"内置 provider 优先"限制。
async function injectPluginWebScripts(): Promise<void> {
  try {
    const api = (window as any).electronAPI;
    if (!api || typeof api.getPluginWebScripts !== 'function') return;
    const r = await api.getPluginWebScripts();
    const list = (r && r.success && r.scripts) || [];
    if (!list.length) return;
    const href = window.location.href;
    for (const s of list) {
      // match 支持：空(全部) / 正则字符串 / 子串
      let matched = true;
      if (s.match) {
        try { matched = new RegExp(s.match).test(href); }
        catch (_) { matched = href.indexOf(s.match) >= 0; }
      }
      if (!matched) continue;
      try {
        await webFrame.executeJavaScript(s.script);
        console.log('[Cuckoo Code][插件脚本] 已注入: ' + s.name);
      } catch (err: any) {
        console.error('[Cuckoo Code][插件脚本] 注入失败 (' + s.name + '):', err && err.message);
      }
    }
  } catch (err: any) {
    console.error('[Cuckoo Code][插件脚本] 获取失败:', err && err.message);
  }
}

// ========== P4.2-A：回调注入（overlay 不依赖 bridge）==========
wireEvents({
  onInterceptedResponse,
  onTaskIdle,
  onStream,
  // 工具开始执行 → 清空 TPS（overlay 侧的 onToolStart 只关心"开始"相位）
  onToolStart: (cb) => onToolCall((ev: any) => { if (ev && ev.phase === 'start') cb(); }),
  // overlay 不直接 import bridge：压缩实现由 entry 注入，避免反向依赖。
  compaction: {
    runCompaction,
    checkPendingCompact,
    checkPendingInit,
    checkPendingSwitchShare,
    checkPendingTruncate,
  },
});

// ========== 初始化 ==========

// 用户名/会话相关状态（供 handleUrlChanged 使用）
let lastSentUserName = '';
let lastUserNameKey = '';

/**
 * URL 变化统一处理（由主进程 cuckoo-url-changed 事件 / popstate / hashchange 触发）：
 * 刷新首页模式、检测会话切换、更新窗口名。
 */
function handleUrlChanged(): void {
  // URL/会话切换：清空滚动跟随缓存，避免指向旧会话容器（旧节点可能以 visibility:hidden 保留）
  try { resetScrollFollow(window.location.href); } catch (_) {}
  try { ui.updateHomeMode(); } catch (_) {}
  try { checkSessionChange(); } catch (_) {}
  try { refreshTokenForCurrentSession(); } catch (_) {}
  try {
    const url = window.location.href;
    const m = url.match(/\/chat\/s\/([a-f0-9-]+)/i);
    const key = m ? m[1] : '(home)';
    if (key === lastUserNameKey && lastSentUserName) return;
    lastUserNameKey = key;
    const provider = getProviderByUrl(url);
    if (!provider || typeof provider.extractUserInfo !== 'function') return;
    const text = provider.extractUserInfo();
    if (text && text !== lastSentUserName) {
      lastSentUserName = text;
      (window as any).electronAPI.updateWindowName(text).catch(() => {});
    }
  } catch (_) {}
}

/**
 * 登录页等待退出：只在 auth 页面启动，登录成功或 SPA 跳到正常页后
 * 补注入 hook + 补初始化 overlay。不 patch history.pushState/replaceState
 * （那会把原生函数换成有源码的包装函数，等于新增指纹）；优先用原生
 * Navigation API 的 navigatesuccess，popstate/hashchange 兜底，最后 1.5s 轮询。
 */
let authWatchStarted = false;
let authWatchTimer: any = null;
function watchAuthExit(): void {
  if (authWatchStarted) return;
  authWatchStarted = true;

  function stop(): void {
    if (!authWatchStarted) return;
    authWatchStarted = false;
    if (authWatchTimer) {
      clearInterval(authWatchTimer);
      authWatchTimer = null;
    }
    window.removeEventListener('popstate', check);
    window.removeEventListener('hashchange', check);
    const nav = (window as any).navigation;
    if (nav && typeof nav.removeEventListener === 'function') {
      nav.removeEventListener('navigatesuccess', check);
    }
  }

  function check(): void {
    if (isAuthPage(window.location.href)) return;
    stop();
    injectProviderHook();
    init();
  }

  window.addEventListener('popstate', check);
  window.addEventListener('hashchange', check);
  const nav = (window as any).navigation;
  if (nav && typeof nav.addEventListener === 'function') {
    // Navigation API 覆盖 pushState/replaceState，且不需要改写原生 history 方法。
    nav.addEventListener('navigatesuccess', check);
  }
  authWatchTimer = setInterval(check, 1500);
  check();
}

/**
 * 初始化 Cuckoo Code 扩展
 * 注入样式、覆盖层 HTML，绑定事件，启动回复监听（拦截或 DOM 观察）
 */
let overlayInitialized = false;
function init(): void {
  if (overlayInitialized) return;
  // 登录/OAuth 页不注入 overlay / 插件 / 监听器；UA 修正已在本文件顶层单独注入。
  // 这是登录页最容易被 `document.querySelectorAll('[id^=cuckoo]')` 抓到的特征。
  if (isAuthPage(window.location.href)) {
    watchAuthExit();
    return;
  }
  overlayInitialized = true;
  // 子代理窗口：注册完成判定（onInterceptedResponse 计数），但 overlay 照常初始化
  const subCfg = initSubagentIfNeeded();
  if (subCfg) {
    // 子代理窗口在新对话页，但需要完整面板 → 抑制首页模式
    try { ui.setSuppressHomeMode(true); } catch (_) { /* ignore */ }
    // 子代理共享父窗口 localStorage，不参与 token 统计（否则污染"今日窗口"）
    try { setIsSubagentWindow(true); } catch (_) { /* ignore */ }
    // 子代理完成属内部过程，不弹"任务完成"通知（源头拦截，避免销毁竞态误弹到主窗口）
    try { setSuppressAiNotification(true); } catch (_) { /* ignore */ }
  }
  try {
    ui.injectCSS();
    ui.injectOverlay();
    projectDir.initProjectDirSection();
    // 子代理窗口：显示继承的项目目录（它没有 project-dir-updated 事件）
    if (subCfg && subCfg.projectDir) {
      try { projectDir.updateProjectDirDisplay(subCfg.projectDir); } catch (_) { /* ignore */ }
    }
    bindEvents();
    ui.updateHomeMode();

    // URL 变化：主进程 did-navigate/-in-page 会推 'cuckoo-url-changed'
    ipcRenderer.on('cuckoo-url-changed', handleUrlChanged);
    // 设置读写（壳页面设置页 → 主进程转发 → 这里读写 localStorage，再回执）
    ipcRenderer.on('cuckoo-get-settings', (_e: any, { reqId }: any) => {
      try {
        const data = settingsPanel.getSettingsData();
        ipcRenderer.send('cuckoo-settings-result', { reqId, ok: true, data });
      } catch (err: any) {
        ipcRenderer.send('cuckoo-settings-result', { reqId, ok: false, error: err.message });
      }
    });
    // 统一设置同步：主进程权威源 → 本页面 localStorage（hook / loop 运行时同步读取）
    ipcRenderer.on('cuckoo-sync-settings', (_e: any, payload: any) => {
      try {
        const data = payload && payload.data;
        if (data) settingsPanel.applySettingsData(data);
      } catch (err: any) {
        console.error('[Cuckoo Code] 同步全局设置失败:', err && err.message);
      }
    });
    ipcRenderer.on('cuckoo-save-settings', (_e: any, { reqId, data }: any) => {
      try {
        const res = settingsPanel.applySettingsData(data);
        ipcRenderer.send('cuckoo-settings-result', { reqId, ok: res.success, data: res.success ? settingsPanel.getSettingsData() : null, error: res.error });
      } catch (err: any) {
        ipcRenderer.send('cuckoo-settings-result', { reqId, ok: false, error: err.message });
      }
    });
    ipcRenderer.on('cuckoo-reset-settings', (_e: any, { reqId }: any) => {
      try {
        const data = settingsPanel.resetSettingsData();
        ipcRenderer.send('cuckoo-settings-result', { reqId, ok: true, data });
      } catch (err: any) {
        ipcRenderer.send('cuckoo-settings-result', { reqId, ok: false, error: err.message });
      }
    });
    // 暴露给 overlay 保存自动压缩配置
    (window as any).saveAutoCompactGlobal = (enabled: boolean, threshold: number) => {
      ipcRenderer.invoke('save-autocompact', { data: { enabled, threshold } }).catch(() => {});
    };

    // 接收主进程的全局设置广播，同步到 localStorage
    ipcRenderer.on('cuckoo-sync-settings', (_e: any, { data }: any) => {
      try {
        if (data.autoCompactEnabled !== undefined) {
          localStorage.setItem('cuckoo-auto-compact-enabled', data.autoCompactEnabled ? '1' : '0');
        }
        if (data.autoCompactThreshold !== undefined) {
          localStorage.setItem('cuckoo-auto-compact-threshold', String(data.autoCompactThreshold));
        }
        if (data.contextSwitchEnabled !== undefined) localStorage.setItem('cuckoo-context-switch-enabled', data.contextSwitchEnabled ? '1' : '0');
        if (data.contextSwitchThreshold !== undefined) localStorage.setItem('cuckoo-context-switch-threshold', String(data.contextSwitchThreshold));
        // 随机长暂停（需求 115）：主进程单位秒/概率，localStorage 存毫秒（与 overlay/events.ts:521-527 读取口径一致）
        if (data.pauseEnabled !== undefined) {
          localStorage.setItem('cuckoo-pause-enabled', data.pauseEnabled ? '1' : '0');
        }
        if (data.pauseChance !== undefined) {
          localStorage.setItem('cuckoo-pause-chance', String(data.pauseChance));
        }
        if (data.pauseMin !== undefined) {
          localStorage.setItem('cuckoo-pause-min', String(Math.round(Number(data.pauseMin) * 1000)));
        }
        if (data.pauseMax !== undefined) {
          localStorage.setItem('cuckoo-pause-max', String(Math.round(Number(data.pauseMax) * 1000)));
        }
      } catch (_) { /* ignore */ }
    });
    ipcRenderer.on('cuckoo-trigger-compact', (_e: any, payload: any) => {
      const reqId = payload && payload.reqId;
      const data = payload && payload.data;
      try {
        // 主进程传下来的项目目录优先：overlay 侧 state 在刷新/导航后常为空，
        // 直接用它会导致压缩段3（新会话初始化）丢失 projectDir、注入失败。
        triggerCompaction(data && data.projectDir ? data.projectDir : undefined);
        ipcRenderer.send('cuckoo-autocompact-result', { reqId, ok: true });
      } catch (err: any) {
        ipcRenderer.send('cuckoo-autocompact-result', { reqId, ok: false, error: err.message });
      }
    });
    // 窗口组切换：主进程请求"全量分享当前会话"。
    // 直接读 IDB 常失败（同会话内 IDB 不更新）；改用"清 IDB + 刷新 + 等重建"流程，
    // 刷新后由 overlay/events.ts → compaction.checkPendingSwitchShare 完成分享并回执。
    ipcRenderer.on('cuckoo-switch-share', async (_e: any, { reqId, withSummary }: any) => {
      try {
        // withSummary=true：上下文阈值切换，先生成摘要再分享最近 20%（压缩同款流程）
        await prepareSwitchShare(reqId, !!withSummary);
      } catch (err: any) {
        ipcRenderer.send('cuckoo-switch-share-result', { reqId, ok: false, error: err.message });
      }
    });
    // 纯净模式真截断·段1：
    //  - 快路径：IDB 已就绪 → 直接造分享并回执（1~3 秒，不刷新）
    //  - 慢路径：清 IDB + 刷新重建完整历史 → 由 overlay/events.ts → checkPendingTruncate 继续
    ipcRenderer.on('cuckoo-truncate-prepare', (_e: any, { webMsgId, newText }: any) => {
      Promise.resolve()
        .then(() => prepareTruncate(webMsgId, newText || ''))
        .catch((err: any) => {
          ipcRenderer.send('cuckoo-truncate-share-ready', { error: (err && err.message) || '截断准备失败' });
        });
    });
    // 追加文本到输入框末尾（MCP 名等，不发送）
    ipcRenderer.on('cuckoo-append-input', (_e: any, data: any) => {
      try {
        const text = data && data.text;
        if (typeof text === 'string' && text) {
          chatInput.appendTextToInput(text);
        }
      } catch (err: any) {
        console.error('[Cuckoo Code] 追加文本失败:', err.message);
      }
    });
    // 快捷提示词：主进程（由壳页面触发）→ 填入输入框（+ 可选发送）
    ipcRenderer.on('cuckoo-trigger-snippet', (_e: any, data: any) => {
      try {
        const content = data && data.content;
        const autoSend = !!(data && data.autoSend);
        if (typeof content === 'string' && content) {
          chatInput.insertSnippet(content, autoSend);
        }
      } catch (err: any) {
        console.error('[Cuckoo Code] 处理快捷提示词失败:', err.message);
      }
    });
    window.addEventListener('popstate', handleUrlChanged);
    window.addEventListener('hashchange', handleUrlChanged);
    // 首次延迟执行，确保 overlay 已注入
    setTimeout(ui.updateHomeMode, 500);

    // 默认显示覆盖层 - 兜底强制显示
    ui.forceShowOverlay();

    // 拦截模式：监听主世界注入器派发的 'cuckoo-ai-response' 事件
    startInterceptObserver();

    // 切回窗口时智能跟随底部：有新内容且在底部附近才滚到底，不打断翻历史
    try { startScrollFollow(); } catch (err) { console.warn('[Cuckoo Code] 启动滚动跟随失败:', err); }

    // 启动自动重试引擎（订阅失败事件）
    startRetryEngine();

    // 启动看门狗（订阅 SSE 流静默事件）+ 会话切换监视
    startWatchdog();
    startSessionWatcher();

    // 纯净对话模式：把回复/工具调用上报主进程，并接收用户消息
    initHarnessBridge();

    // 远程控制：上报 AI 回复/流式/工具状态给手机
    // 子代理窗口**必须**跳过：子代理复用父 profileId（profile.ts createSubagentProfile），
    // 它收工时的 requestAbort → emitUserStop 会上报 ai-stop，主进程按父 profileId 广播，
    // 手机就会在父对话仍在跑时莫名弹「已停止生成」；流式/工具事件同样会串进主对话气泡。
    if (!subCfg) initRemoteBridge();

    // Cuckoo 插件系统：加载 dsh/*.js 风格插件（异步，不阻塞）
    // 子代理窗口不加载 UI 插件——否则每个子代理都会注入一份面板（如 MCP 桥）浮到主窗口上。
    if (!subCfg) {
      initPlugins().catch((err: any) => {
        console.error('[Cuckoo Code] 加载 DSH 插件失败:', err && err.message ? err.message : err);
      });
    }
    // 监听插件热重载通知（启用/禁用插件时主进程推送）
    bindPluginReload();

    // 窗口组探测：若本次导航带 cuckoo-probe 标记，发测试消息判限流
    initProbeIfNeeded();

    // 插件网页注入脚本（按 URL 匹配注入主世界）
    injectPluginWebScripts();
  } catch (err) {
    console.error('[Cuckoo Code] init() 出错:', err);
    // 兜底：即使出错也强制显示面板
    ui.forceShowOverlay();
  }

  // 定期巡检：防止面板被意外隐藏
  ui.startOverlayWatcher();

  // 15 秒低频兜底：主进程 URL 事件若漏发（罕见路由方式），这里补一次
  setInterval(() => {
    try {
      ui.updateHomeMode();
      checkSessionChange();
    } catch (_) {}
  }, 15000);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
