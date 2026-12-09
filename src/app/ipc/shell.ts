/**
 * IPC：地址栏壳页面（shell）的导航控制
 * 壳页面通过 window.shellAPI 调用这些通道操作下方 WebContentsView 中的 AI 页面。
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as windowState from '../window.js';
import * as profileManager from '../profile.js';
import { getProvider } from '../../providers/registry.js';
import { setWindowUsage, getTotal, getTodayTotal, getRecentDailyTotal, getWindowUsageList, cleanupSubagentKeys } from '../token-stats.js';
import { resolveAsset } from '../../infra/paths.js';
import * as updater from '../../updater/index.js';
// 新对话要让 harness 视图一起重置 —— 两个入口共用同一段逻辑，避免行为分叉
import { prepareNewConversation, applyNewSessionPreset, pushHarnessState } from './harness.js';
import { initProject } from '../../session/project-context.js';
import { ensureWorkspaceTrust } from '../workspace-trust-prompt.js';
import { isApiTransportProvider } from '../../api-transport/provider.js';
import { startNewApiSession } from '../../api-transport/runtime.js';

const require = createRequire(import.meta.url);
const { ipcMain, app, shell, BrowserWindow } = require('electron');

/** 取事件来源对应的 AI 页面 view */
function viewOf(event: any): any {
  return windowState.getViewByWebContents(event.sender);
}

/** API 窗口没有真实网页，任何网页导航都必须拒绝（UI 已隐藏，这里补 IPC 防线） */
function isApiWindowEvent(event: any): boolean {
  const ctx = windowState.getContextByWebContents(event.sender);
  return !!(ctx && isApiTransportProvider(ctx.providerId));
}

/**
 * 默认的网页会话列表抓取：扫 a[href]，按 sessionUrlBase 的 pathname 前缀过滤。
 * 必须自包含（会被 toString 序列化后注入 AI 页面主世界执行），
 * 只使用 doc / win / base 三个入参与浏览器全局。
 */
function defaultSessionListFn(doc: any, win: any, base: any) {
  try {
    var basePath = '';
    try { basePath = new win.URL(base).pathname; } catch (e) { basePath = ''; }
    var anchors = doc.querySelectorAll('a[href]');
    var seen: any = {}, out: any[] = [];
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var href = a.href || '';
      if (!href) continue;
      if (basePath && href.indexOf(basePath) === -1) continue;
      var title = String(a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!title) continue;
      if (seen[href]) continue;
      seen[href] = 1;
      var cls = (typeof a.className === 'string') ? a.className : '';
      out.push({ title: title, href: href, active: cls.indexOf('active') !== -1 || a.getAttribute('aria-current') === 'page' });
    }
    return out.slice(0, 100);
  } catch (e) { return []; }
}

/** 把当前 URL 与前进/后退可用状态推送给壳页面 */
function pushUrlState(view: any): void {
  if (!view || !view.webContents || view.webContents.isDestroyed()) return;
  const wc = view.webContents;
  const ctx = windowState.getContextByWebContents(wc);
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  const history = wc.navigationHistory;
  ctx.win.webContents.send('shell-url-updated', {
    url: wc.getURL(),
    canGoBack: history ? history.canGoBack() : false,
    canGoForward: history ? history.canGoForward() : false,
  });
}

/** 把系统总累计广播给所有窗口的壳页面 */
function broadcastSystemTotal(): void {
  const total = getTotal();
  for (const ctx of windowState.getAllContexts()) {
    try {
      if (ctx && ctx.win && !ctx.win.isDestroyed()) {
        ctx.win.webContents.send('shell-total-updated', { systemTotal: total });
      }
    } catch (_) {}
  }
}

/** 把各窗口今日用量广播给所有窗口的壳页面（供柱图展示） */
function broadcastWindowUsage(): void {
  const payload = { todayTotal: getTodayTotal(), windows: getWindowUsageList(), daily: getRecentDailyTotal(10) };
  for (const ctx of windowState.getAllContexts()) {
    try {
      if (ctx && ctx.win && !ctx.win.isDestroyed()) {
        ctx.win.webContents.send('shell-window-usage', payload);
      }
    } catch (_) {}
  }
}

/** 把项目目录推送给壳页面（地址栏最左） */
function pushProjectDir(view: any, dir: string | null): void {
  const ctx = view ? windowState.getContextByWebContents(view.webContents) : null;
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  ctx.win.webContents.send('shell-project-dir', dir || null);
}

/** 把 token 数据推送给壳页面的状态条 */
function pushTokenUsage(view: any, context: number, cumulative: number, windowCumulative = 0, todayCumulative = 0, daily: any = null, contextLimit = 0): void {
  const ctx = view ? windowState.getContextByWebContents(view.webContents) : null;
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  ctx.win.webContents.send('shell-token-updated', {
    context, contextLimit, cumulative, windowCumulative, todayCumulative, daily,
    todayTotal: getTodayTotal(),
    dailyTotal: getRecentDailyTotal(10),
    windows: getWindowUsageList(),
  });
}

/** 把输出速度（TPS）展示文本推送给壳页面状态条 */
function pushTps(view: any, text: string): void {
  const ctx = view ? windowState.getContextByWebContents(view.webContents) : null;
  if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
  ctx.win.webContents.send('shell-tps-updated', { tps: typeof text === 'string' ? text : '' });
}

function registerShellIpc(): void {
  // ===== 自绘标题栏：窗口控制（无边框窗口由壳页面按钮驱动）=====
  ipcMain.handle('shell-window-minimize', (event: any) => {
    try { BrowserWindow.fromWebContents(event.sender)?.minimize(); } catch (_) {}
  });
  ipcMain.handle('shell-window-maximize', (event: any) => {
    try {
      const w = BrowserWindow.fromWebContents(event.sender);
      if (!w) return;
      if (w.isMaximized()) w.unmaximize(); else w.maximize();
    } catch (_) {}
  });
  ipcMain.handle('shell-window-close', (event: any) => {
    try { BrowserWindow.fromWebContents(event.sender)?.close(); } catch (_) {}
  });
  ipcMain.handle('shell-window-is-maximized', (event: any) => {
    try { return !!BrowserWindow.fromWebContents(event.sender)?.isMaximized(); } catch (_) { return false; }
  });

  // 启动时清理子代理遗留的 token 统计键（历史 bug：子代理上报污染系统总累计）
  try { cleanupSubagentKeys(); } catch (_) { /* ignore */ }
  // AI 页面报告 token（上下文 + 对话累计 + 窗口累计 + 今日累计）→ 转发给壳页面状态条
  ipcMain.handle('update-token-usage', async (event: any, { context, cumulative, windowCumulative, todayCumulative, daily, contextLimit }: any) => {
    const view = viewOf(event);
    if (view && typeof context === 'number') {
      pushTokenUsage(
        view,
        context,
        typeof cumulative === 'number' ? cumulative : 0,
        typeof windowCumulative === 'number' ? windowCumulative : 0,
        typeof todayCumulative === 'number' ? todayCumulative : 0,
        Array.isArray(daily) ? daily : null,
        typeof contextLimit === 'number' ? contextLimit : 0
      );
    }
    // 更新系统总累计 + 窗口今日用量，并广播给所有窗口
    try {
      const ctx = view ? windowState.getContextByWebContents(view.webContents) : null;
      // 子代理与父窗口共用 profileId，写入的是同一个键（幂等，不会重复累计）。
      if (ctx && ctx.profileId && typeof windowCumulative === 'number') {
        let name = '';
        try { const p = profileManager.getProfileById(ctx.profileId); if (p && p.name) name = p.name; } catch (_) {}
        setWindowUsage(ctx.profileId, {
          cumulative: windowCumulative,
          today: typeof todayCumulative === 'number' ? todayCumulative : undefined,
          name,
        });
        broadcastSystemTotal();
        broadcastWindowUsage();
      }
    } catch (_) {}
    return { success: true };
  });

  // 输出速度（TPS）→ 转发给壳页面状态条
  ipcMain.handle('update-tps', async (event: any, { text }: any) => {
    const view = viewOf(event);
    if (view) pushTps(view, text);
    return { success: true };
  });

  // 查询当前系统总累计（壳页面加载时拉取一次）
  ipcMain.handle('get-system-total', async () => {
    return { success: true, systemTotal: getTotal() };
  });

  // 查询各窗口今日用量（壳页面加载时拉取一次）
  ipcMain.handle('get-window-usage', async () => {
    return { success: true, todayTotal: getTodayTotal(), windows: getWindowUsageList(), daily: getRecentDailyTotal(10) };
  });


  // ===== 侧栏「对话」分页：读网页端会话列表（DOM 实时读取，天然同步）+ 导航 =====
  ipcMain.handle('web-list-sessions', async (event: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    const view = ctx ? ctx.view : null;
    if (!view || !view.webContents || view.webContents.isDestroyed()) return { success: false, sessions: [] };
    const provider = (ctx && ctx.providerId) ? getProvider(ctx.providerId) : null;
    const base = (provider && provider.sessionUrlBase) || '';
    try {
      // 平台可提供自定义抓取实现（侧栏非 a[href] 结构时必需），否则用默认实现
      const fn = (provider && typeof provider.getSessionListFn === 'function')
        ? provider.getSessionListFn()
        : defaultSessionListFn;
      if (typeof fn !== 'function') return { success: false, error: 'getSessionListFn 未返回函数', sessions: [] };
      const list = await view.webContents.executeJavaScript('(' + fn.toString() + ')(document, window, ' + JSON.stringify(base) + ')');
      return { success: true, sessions: list || [], currentUrl: view.webContents.getURL() };
    } catch (err: any) {
      return { success: false, error: err.message, sessions: [] };
    }
  });
  ipcMain.handle('web-navigate-session', async (event: any, { url }: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    const view = ctx ? ctx.view : null;
    if (!view || !url) return { success: false };
    if (ctx && isApiTransportProvider(ctx.providerId)) {
      return { success: false, error: 'api-mode-no-web-navigation' };
    }
    try { await view.webContents.loadURL(url); return { success: true }; }
    catch (err: any) { return { success: false, error: err.message }; }
  });
  // 新对话：在当前项目中开新会话（导航到平台首页 + 沿用当前项目目录自动初始化）
  ipcMain.handle('web-new-conversation', async (event: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    const view = ctx ? ctx.view : null;
    // 新建对话完成 → 通知壳页面隐藏 loading 遮罩（各分支均会触发，否则遮罩残留到 15s 兜底）
    const notifyDone = () => {
      try { if (ctx && ctx.win && !ctx.win.isDestroyed()) ctx.win.webContents.send('shell-newconv-done'); } catch (_) { /* ignore */ }
    };
    // API 模式没有网页输入框，不能走网页的 loadURL + initProject 注入系统提示词，
    // 否则 harness 会一直停在“系统提示词准备中”。这里只清 API 历史和 harness 视图。
    if (ctx && isApiTransportProvider(ctx.providerId)) {
      const r = await startNewApiSession(ctx);
      if (!r.success) { notifyDone(); return { success: false, error: r.error }; }
      prepareNewConversation(ctx, r.sessionId);
      // reset/prepare 后立即同步 needInit，避免已有项目仍显示“首次选择项目”
      pushHarnessState(ctx);
      notifyDone();
      return { success: true, sessionId: r.sessionId };
    }
    if (!view) { notifyDone(); return { success: false }; }
    const provider = (ctx && ctx.providerId) ? getProvider(ctx.providerId) : null;
    const url = provider && provider.homeUrl ? provider.homeUrl : '';
    if (!url) { notifyDone(); return { success: false, error: 'no-home-url' }; }
    // 沿用当前项目目录：新对话仍绑定同一个项目，无需用户重新选择。
    // 取不到（未初始化项目）则退化为纯新会话，与旧行为一致。
    const currentDir = (ctx && ctx.sessionStore && ctx.sessionStore.state)
      ? (ctx.sessionStore.state.selectedProjectDir || null) : null;
    // 这里曾只做 loadURL —— AI 网页换了新会话，但 harness 视图完全不知道，
    // 于是消息流/计划/目标/附件全留在屏幕上（"新对话"后满屏残留）。
    prepareNewConversation(ctx);
    // 防快速双击「新对话」：清理上一次未完成的 did-finish-load 监听与定时器。
    // 否则两次导航合并为一次 did-finish-load 事件 → 两个监听器都触发 → initProject 重复执行。
    const wc = view.webContents;
    const ctxAny = ctx as any;
    if (ctxAny.__newConvOnLoad) {
      try { wc.off('did-finish-load', ctxAny.__newConvOnLoad); } catch (_) { /* ignore */ }
      ctxAny.__newConvOnLoad = null;
    }
    if (ctxAny.__newConvTimer) {
      try { clearTimeout(ctxAny.__newConvTimer); } catch (_) { /* ignore */ }
      ctxAny.__newConvTimer = null;
    }
    // 记录导航前 URL：若目标与当前相同（用户已在首页点「+」），Electron 可能不派发
    // did-finish-load → onLoad 不执行 → 遮罩残留到 15s 兜底。故需短路处理。
    const beforeUrl = (() => { try { return wc.getURL(); } catch (_) { return ''; } })();
    let onLoad: (() => void) | null = null;
    if (currentDir) {
      // 有当前项目 → 等页面加载完自动注入系统提示词（不弹目录框，复用 new-conversation-for-project 的加载等待逻辑）
      onLoad = () => {
        try { wc.off('did-finish-load', onLoad!); } catch (_) { /* ignore */ }
        onLoad = null;
        ctxAny.__newConvOnLoad = null;
        // 页面加载完即可发系统提示词：initial-prompt 监听器在 preload 顶层**同步注册**
        // （preload 先于页面脚本执行，did-finish-load 时必然已就绪），输入框就绪由
        // chat-input 的轮询保证（每 500ms 找一次）—— 故无需固定等 2s，仅留极短渲染缓冲。
        // 原实现固定等 400ms（等首屏渲染稳定），但 DeepSeek 首页的输入框
        // 通常在 did-finish-load 后 100~300ms 内就出现 → 白等 100-300ms。
        // 改为轮询检测 input（每 100ms，最多 1.5 秒），出现即走初始化。
        const waitInput = (deadline: number, cb: () => void) => {
          const tryCheck = () => {
            if (wc.isDestroyed()) return;
            wc.executeJavaScript('!!document.querySelector("textarea")')
              .then((ready: boolean) => {
                if (ready || Date.now() >= deadline) { cb(); return; }
                setTimeout(tryCheck, 100);
              })
              .catch(() => { if (Date.now() >= deadline) cb(); else setTimeout(tryCheck, 100); });
          };
          tryCheck();
        };
        ctxAny.__newConvTimer = setTimeout(() => {
          ctxAny.__newConvTimer = null;
          waitInput(Date.now() + 1500, async () => {
            try {
              // 平台功能开关预设（如 DeepSeek 开深度思考、关智能搜索）必须在发提示词前落定
              await applyNewSessionPreset(ctx);
              // 沿用当前项目开新对话 → 仍需过信任门；ensureWorkspaceTrust 内部对已信任目录直接短路（不弹）。
              try { await ensureWorkspaceTrust(ctx ? ctx.win : null, currentDir); }
              catch (err: any) { console.warn('[Cuckoo Code] 信任门异常，按不信任处理:', err && err.message); }
              await initProject(false, ctx, currentDir, false, '', false);
            } catch (err: any) { console.log('[Cuckoo Code] 新对话初始化项目失败: ' + (err && err.message)); }
            finally { notifyDone(); }
          });
        }, 50);
      };
      ctxAny.__newConvOnLoad = onLoad;
      try { wc.on('did-finish-load', onLoad); } catch (_) { /* ignore */ }
    }
    // 抑制首页「首次使用」提示：用户在主动开新对话，不该被"初始化项目"弹窗打断。
    // 标记写入 AI 页面 localStorage（同源，跨 loadURL 导航存活），供 overlay 读取。
    try {
      await view.webContents.executeJavaScript('try{localStorage.setItem("cuckoo-new-conv-ts",String(Date.now()))}catch(e){}');
    } catch (_) { /* ignore */ }
    try {
      await view.webContents.loadURL(url);
      // 无项目目录分支：不会走 initProject，导航完成即算完成（延迟一点让首页渲染稳定）。
      // 平台默认开关同样要在此时落定——否则"未绑定项目直接开新对话"这条路径
      // 会漏掉预设，用户看到的开关状态与其它入口不一致。
      if (!currentDir) {
        applyNewSessionPreset(ctx).catch(() => { /* 内部已静默 */ }).finally(() => notifyDone());
      }
      // 同 URL 导航：did-finish-load 可能不触发 → 手动触发 onLoad（走 initProject + notifyDone）
      else if (beforeUrl === url && onLoad) { setTimeout(onLoad, 100); }
      return { success: true };
    } catch (err: any) {
      // loadURL 失败：did-finish-load 不会触发，必须显式移除监听器，否则残留累积
      if (onLoad) { try { wc.off('did-finish-load', onLoad); } catch (_) { /* ignore */ } }
      ctxAny.__newConvOnLoad = null;
      notifyDone();
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('shell-navigate', async (event: any, { url }: any) => {
    const view = viewOf(event);
    if (!view || !url) return { success: false };
    if (isApiWindowEvent(event)) return { success: false, error: 'api-mode-no-web-navigation' };
    try {
      await view.webContents.loadURL(url);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('shell-back', async (event: any) => {
    if (isApiWindowEvent(event)) return { success: false, error: 'api-mode-no-web-navigation' };
    const view = viewOf(event);
    if (view && view.webContents.navigationHistory.canGoBack()) {
      view.webContents.navigationHistory.goBack();
    }
    return { success: true };
  });

  ipcMain.handle('shell-forward', async (event: any) => {
    if (isApiWindowEvent(event)) return { success: false, error: 'api-mode-no-web-navigation' };
    const view = viewOf(event);
    if (view && view.webContents.navigationHistory.canGoForward()) {
      view.webContents.navigationHistory.goForward();
    }
    return { success: true };
  });

  ipcMain.handle('shell-reload', async (event: any) => {
    if (isApiWindowEvent(event)) return { success: false, error: 'api-mode-no-web-navigation' };
    const view = viewOf(event);
    if (!view || view.webContents.isDestroyed()) return { success: false };
    view.webContents.reload();
    
    // 同步重置纯净视图（如果已创建），防止底层网页重载后纯净页面状态脱节
    const ctx = windowState.getContextByWebContents(view.webContents);
    const hv = ctx && (ctx as any).harnessView;
    if (hv && !hv.webContents.isDestroyed()) {
      try { hv.webContents.reloadIgnoringCache(); } catch (_) { /* ignore */ }
    }
    return { success: true };
  });

  ipcMain.handle('shell-home', async (event: any) => {
    if (isApiWindowEvent(event)) return { success: false, error: 'api-mode-no-web-navigation' };
    const view = viewOf(event);
    if (!view) return { success: false };
    const ctx = windowState.getContextByWebContents(view.webContents);
    if (!ctx || !ctx.providerId) return { success: false };
    const provider = getProvider(ctx.providerId);
    if (!provider) return { success: false };
    try {
      await view.webContents.loadURL(provider.homeUrl);
      // 同步重置纯净视图（首页等价于新对话，丢弃残留状态）
      const hv = ctx && (ctx as any).harnessView;
      if (hv && !hv.webContents.isDestroyed()) {
        try { hv.webContents.send('harness-event', { type: 'reset' }); } catch (_) { /* ignore */ }
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // 应用信息（关于页：版本号）
  ipcMain.handle('get-app-info', async () => {
    let version = '';
    try { version = app.getVersion(); } catch (_) {}
    return { success: true, version };
  });

  // 打开外部链接（关于页：GitHub 源码地址）
  ipcMain.handle('open-external', async (_event: any, { url }: any) => {
    try {
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return { success: false };
      await shell.openExternal(url);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // 内嵌站点拒绝 OAuth 时，在系统浏览器中打开当前安全网页
  ipcMain.handle('open-current-external', async (event: any) => {
    try {
      const view = viewOf(event);
      const url = view && !view.webContents.isDestroyed() ? view.webContents.getURL() : '';
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return { success: false, error: '当前页面不是网页地址' };
      await shell.openExternal(url);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // 检查更新（关于页按钮）
  ipcMain.handle('check-update', async () => {
    try {
      await updater.checkForUpdates();
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // 取 assets 图片的 file:// URL（关于页 QQ 群图片）
  ipcMain.handle('get-asset-url', async (_event: any, { rel }: any) => {
    try {
      if (typeof rel !== 'string' || !rel) return { success: false };
      const abs = resolveAsset(rel);
      return { success: true, url: pathToFileURL(abs).href };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // 查询当前项目目录（壳页面加载时拉取一次）
  ipcMain.handle('get-project-dir', async (event: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    const dir = (ctx && ctx.sessionStore && ctx.sessionStore.state && ctx.sessionStore.state.selectedProjectDir) || null;
    return { success: true, dir };
  });

  // 壳页面上报真实可视尺寸 → 记录并重新布局（修正 Windows 菜单栏导致的高度误差）
  ipcMain.on('shell-report-size', (event: any, { w, h }: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
    const win = ctx.win;
    if (typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) {
      win.__ckShellWidth = w;
      win.__ckShellHeight = h;
      try { if (typeof win.__ckLayout === 'function') win.__ckLayout(); } catch (_) {}
    }
  });

  // API 窗口没有真实网页：壳页面初始化时主动查询，避免事件竞态导致浏览器栏没隐藏
  ipcMain.handle('shell-get-api-mode', async (event: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    return { success: true, api: !!(ctx && isApiTransportProvider(ctx.providerId)) };
  });

  // 切换纯净对话模式（Harness）：壳页面「纯净模式/原版模式」按钮调用
  ipcMain.handle('shell-toggle-harness', async (event: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    if (!ctx || !ctx.win || ctx.win.isDestroyed()) return { success: false };
    const win = ctx.win;
    try { win.__ckToggleHarness?.(); } catch (_) { /* ignore */ }
    return { success: true, harness: !!win.__ckHarnessVisible };
  });

  // ===== 侧边栏拖拽调宽 =====
  // 拖拽时把 AI 视图移出（宽0），鼠标事件全落壳页面；主进程轮询鼠标位置算宽度并推回。
  // 松开后恢复 AI 视图。
  ipcMain.on('shell-sidebar-drag-start', (event: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
    const win = ctx.win;
    const view = ctx.view;
    if (win.__ckSidebarDragging) return;
    win.__ckSidebarDragging = true;
    // 移出 AI 视图 + harness 视图（避免鼠标被它们捕获）
    try { if (view && !view.webContents.isDestroyed()) view.setBounds({ x: 0, y: 0, width: 0, height: 0 }); } catch (_) {}
    try {
      const hv = win.__ckHarnessView;
      if (hv && !hv.webContents.isDestroyed()) hv.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    } catch (_) {}
    const { screen } = require('electron');
    const base = ctx.win.getContentBounds(); // 窗口内容区（屏幕坐标）
    const minW = 240; // 与壳页面 sidebar.ts 的 MIN_WIDTH 保持一致
    win.__ckSidebarDragTimer = setInterval(() => {
      try {
        if (!win || win.isDestroyed()) return;
        const pt = screen.getCursorScreenPoint();
        let w = Math.round(pt.x - base.x);
        if (w < minW) w = minW;
        win.__ckSidebarDragWidth = w;
        if (!win.webContents.isDestroyed()) win.webContents.send('shell-sidebar-drag', w);
      } catch (_) { /* ignore */ }
    }, 16);
  });

  ipcMain.on('shell-sidebar-drag-end', (event: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    if (!ctx || !ctx.win || ctx.win.isDestroyed()) return;
    const win = ctx.win;
    if (!win.__ckSidebarDragging) return;
    win.__ckSidebarDragging = false;
    if (win.__ckSidebarDragTimer) { clearInterval(win.__ckSidebarDragTimer); win.__ckSidebarDragTimer = null; }
    const w = win.__ckSidebarDragWidth;
    if (typeof w === 'number') win.__ckSidebarWidth = w;
    // 恢复 AI 视图（按新宽度重排）
    try { if (typeof win.__ckLayout === 'function') win.__ckLayout(); } catch (_) {}
    // 通知壳页面最终宽度（确保一致）
    try { if (!win.webContents.isDestroyed()) win.webContents.send('shell-sidebar-drag', win.__ckSidebarWidth); } catch (_) {}
  });

  // 壳页面全窗口浮层（如提交 diff）开/关时，临时移出/恢复原生视图（AI/harness/overlay）。
  // 原生 WebContentsView 永远盖在壳页面之上，不移出则壳页面 position:fixed 浮层右侧被遮挡。
  ipcMain.handle('shell-set-webview-hidden', async (event: any, { hidden }: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    if (!ctx || !ctx.win || ctx.win.isDestroyed()) return { success: false };
    const win = ctx.win;
    win.__ckWebviewHidden = !!hidden;
    try { if (typeof win.__ckLayout === 'function') win.__ckLayout(); } catch (_) {}
    return { success: true };
  });

  // 取当前窗口名（底部状态栏显示）
  ipcMain.handle('shell-get-window-name', async (event: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    if (!ctx) return { success: false };
    try {
      const profile = profileManager.getProfileById(ctx.profileId);
      return { success: true, name: (profile && profile.name) || ctx.profileId || '' };
    } catch (_) {
      return { success: true, name: ctx.profileId || '' };
    }
  });

  // 设置左侧 Cuckoo 侧边栏宽度（收起=46，展开=460）→ 重新布局 AI 页面
  ipcMain.handle('shell-toggle-sidebar', async (event: any, { width }: any) => {
    const ctx = windowState.getContextByWebContents(event.sender);
    if (!ctx || !ctx.win || ctx.win.isDestroyed()) return { success: false };
    const win = ctx.win;
    win.__ckSidebarWidth = typeof width === 'number' ? width : 460;
    try { if (typeof win.__ckLayout === 'function') win.__ckLayout(); } catch (_) {}
    return { success: true };
  });
}

export { registerShellIpc, pushUrlState, pushTokenUsage, pushProjectDir };
