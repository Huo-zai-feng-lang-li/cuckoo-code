/**
 * 覆盖层按钮事件绑定（编排层）
 * P4.5 拆分：窗口面板 → panels/window-manager、MCP 面板 → panels/mcp-manager、
 * 设置弹窗 → panels/settings、悬浮球拖动 → fab.js。
 */
import { state } from './state.js';
import { hideOverlay, showOverlay, renderHistory, commandHistory, showToast, hideFirstTimeDialog, updateMaskSendPause } from './panel.js';
import { handleInitProject, renderSessions } from './session-list.js';
import { sendToChat, onSendPause, cancelPendingSend } from './chat-input.js';
import { renderWindowList, openWindowManager, closeWindowManager, handleGenerateDoc } from './panels/window-manager.js';
import { loadMcpConfigToJson, renderMcpList, openMcpManager, closeMcpManager, handleMcpSave } from './panels/mcp-manager.js';
import { openSettings, closeSettings, resetSettings, saveSettings } from './panels/settings.js';
import { makeFabDraggable } from './fab.js';
import { getProviderByUrl } from '../providers/registry.js';
import { createTpsMeter, formatTps } from './tps.js';
import { createContextSwitchGate } from './context-switch.js';

// 回调注入（P4.2-A：overlay 不依赖 bridge）
let hooks: {
  onInterceptedResponse?: (cb: (text: string, meta: any) => void) => void;
  onTaskIdle?: (cb: () => void) => void;
  onStream?: (cb: (ev: any) => void) => void;
  /** 工具开始执行（模型本轮输出已结束，正在跑工具）→ 用于清空 TPS 展示 */
  onToolStart?: (cb: () => void) => void;
  /** bridge 侧压缩能力；overlay 不直接 import bridge 模块，避免反向依赖。 */
  compaction?: {
    runCompaction: (projectDir?: string) => Promise<void>;
    checkPendingCompact: () => Promise<boolean>;
    checkPendingInit: () => void;
    checkPendingSwitchShare: () => Promise<boolean>;
    checkPendingTruncate: () => Promise<boolean>;
  };
} = {};
// 服务端权威 token 统计（由 bridge 经回调推送，不共享状态）
let serverTokenUsage: any = null;
let tokenSessionId: string | null = null;
// 本轮流式实时的上下文 token（仅用于显示；不写缓存、不累加，避免污染累计口径）
let liveContext = 0;
// 流式刷新节流（ms）
let lastLiveRefreshAt = 0;
// 推送给壳页面的去重签名（避免流式期间高频 IPC 广播）
let lastPushedTokenSig = '';

// ========== 输出速度（TPS）估算 ==========
// 服务端不给单轮输出 token，只能用流式正文长度估算（见 tps.ts）
const tpsMeter = createTpsMeter();
// 避免高频 IPC：同一展示值不重复推送
let lastPushedTps = '';

/**
 * 把当前 TPS 推送给壳页面状态栏。
 * 生成中实时更新；**生成结束后保留本轮最终速度**（不清零），
 * 直到下一轮生成开始才被新值覆盖。无任何数据时推空串（壳页面显示 "--"）。
 */
function pushTps(): void {
  const text = tpsMeter.value > 0 ? formatTps(tpsMeter.value) : '';
  if (text === lastPushedTps) return;
  lastPushedTps = text;
  try {
    (window as any).electronAPI.updateTps(text).catch(() => {});
  } catch (_) {}
}

// ========== 对话 token 按会话缓存 ==========
const TOKEN_CACHE_KEY = 'cuckoo-token-cache';
// 按天累计（保留所有历史，供后续统计）
const TOKEN_DAILY_KEY = 'cuckoo-token-daily';
// 每日统计口径版本：
//  v1 = 累加完整 acc 但无限膨胀（错误）
//  v2 = 累加 delta（跨天会漏算，与预期不符）
//  v3 = 每天累加"当轮完整 acc"（今天每轮的总量之和，跨天归零）
const DAILY_VERSION_KEY = 'cuckoo-token-daily-version';
const DAILY_VERSION = '3';

/** 是否子代理窗口（由 bridge 注入）。子代理共享父窗口 localStorage，不应参与 token 统计 */
let isSubagentWindow = false;
function setIsSubagentWindow(v: boolean): void { isSubagentWindow = !!v; }

/** 旧口径数据迁移：v1 的今日值是"完整 acc 之和"（会膨胀），不可比，检测到就清空重来 */
function migrateDailyVersion(): void {
  try {
    if (localStorage.getItem(DAILY_VERSION_KEY) !== DAILY_VERSION) {
      localStorage.removeItem(TOKEN_DAILY_KEY);
      localStorage.setItem(DAILY_VERSION_KEY, DAILY_VERSION);
    }
  } catch (_) {}
}

/** 取本地日期字符串 YYYY-MM-DD */
function todayKey(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

/** 某天累加 token（传入"当轮完整 acc"） */
function addDailyToken(delta: number): void {
  // 子代理窗口共享父窗口 localStorage，不应参与 token 统计（E-006）
  if (isSubagentWindow) return;
  if (typeof delta !== 'number' || delta <= 0) return;
  try {
    const raw = localStorage.getItem(TOKEN_DAILY_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    const map = (obj && typeof obj === 'object') ? obj : {};
    const k = todayKey();
    map[k] = (typeof map[k] === 'number' ? map[k] : 0) + delta;
    localStorage.setItem(TOKEN_DAILY_KEY, JSON.stringify(map));
  } catch (_) {}
}

/** 今日累计消耗（今天新消耗的 token；跨天归零） */
function getTodayCumulative(): number {
  try {
    migrateDailyVersion();
    const raw = localStorage.getItem(TOKEN_DAILY_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    const v = obj ? obj[todayKey()] : 0;
    return typeof v === 'number' ? v : 0;
  } catch (_) {
    return 0;
  }
}

/** 近 N 日的每日用量（升序，含今天；缺失日补 0） */
function getRecentDaily(days: number): Array<{ date: string; value: number }> {
  try {
    migrateDailyVersion();
    const raw = localStorage.getItem(TOKEN_DAILY_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    const map = (obj && typeof obj === 'object') ? obj : {};
    const out: Array<{ date: string; value: number }> = [];
    const today = new Date();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      const key = y + '-' + m + '-' + day;
      const v = typeof map[key] === 'number' ? map[key] : 0;
      out.push({ date: key, value: v });
    }
    return out;
  } catch (_) {
    return [];
  }
}

/** 取当前页面对应的会话 ID（无则 null） */
function getCurrentSessionId(): string | null {
  try {
    const provider = getProviderByUrl(window.location.href);
    if (provider && typeof provider.extractSessionId === 'function') {
      return provider.extractSessionId(window.location.href) || null;
    }
  } catch (_) {}
  return null;
}

/** 单个会话的 token 数据 */
interface SessionToken {
  /** 当前上下文总量（最新 accumulated） */
  context: number;
  /** 累计消耗（各轮回复结束时的 accumulated 之和） */
  cumulative: number;
  /** 上次记录的 accumulated（用于去重/判断是否新增一轮） */
  lastAcc: number;
}

/** 读整个 token 缓存（sessionId → SessionToken） */
function readTokenCache(): Record<string, SessionToken> {
  try {
    const raw = localStorage.getItem(TOKEN_CACHE_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    return (obj && typeof obj === 'object') ? obj : {};
  } catch (_) {
    return {};
  }
}

/**
 * 记录某会话的当前上下文 token，并累加累计消耗。
 * 累计消耗 = 各轮回复结束时的 accumulated 之和
 *（DeepSeek 每轮都把完整历史作为 prompt 重发，故每轮实际处理的 token ≈ 当轮 accumulated）。
 * 仅在 acc 相比上次增大时才累加，避免同一轮重复事件重复计数。
 */
function saveTokenForSession(sessionId: string, acc: number): void {
  // 子代理窗口共享父窗口 localStorage，不写缓存/不累加，避免今日统计双计（E-006）
  if (isSubagentWindow) return;
  if (!sessionId || typeof acc !== 'number') return;
  try {
    const cache = readTokenCache();
    let entry: any = cache[sessionId];
    // 兼容旧格式（数字）
    if (typeof entry === 'number') entry = { context: entry, cumulative: entry, lastAcc: entry };
    if (!entry || typeof entry !== 'object') entry = { context: 0, cumulative: 0, lastAcc: 0 };
    const lastAcc = typeof entry.lastAcc === 'number' ? entry.lastAcc : 0;
    if (acc > lastAcc) {
      // 窗口累计：累加"当轮完整上下文"（DeepSeek 每轮都重发完整历史）
      entry.cumulative = (typeof entry.cumulative === 'number' ? entry.cumulative : 0) + acc;
      // 今日窗口：累加"当轮完整 acc"（今天每轮的总量之和）；跨天由 todayKey() 天然归零
      addDailyToken(acc);
    }
    entry.context = acc;
    entry.lastAcc = acc;
    cache[sessionId] = entry;
    // 限制缓存条数，避免无限增长（保留最近 200 个）
    const keys = Object.keys(cache);
    if (keys.length > 200) {
      for (const k of keys.slice(0, keys.length - 200)) delete cache[k];
    }
    localStorage.setItem(TOKEN_CACHE_KEY, JSON.stringify(cache));
  } catch (_) {}
}

/** 窗口累计：本窗口所有会话的累计消耗之和（localStorage 按 partition 隔离，天然是本窗口的） */
function getWindowCumulative(): number {
  try {
    const cache = readTokenCache();
    let sum = 0;
    for (const k of Object.keys(cache)) {
      const e: any = cache[k];
      if (typeof e === 'number') sum += e;
      else if (e && typeof e.cumulative === 'number') sum += e.cumulative;
    }
    return sum;
  } catch (_) {
    return 0;
  }
}

/** 取某会话的 token 数据（兼容旧格式） */
function getTokenForSession(sessionId: string | null): { context: number; cumulative: number } {
  if (!sessionId) return { context: 0, cumulative: 0 };
  const entry: any = readTokenCache()[sessionId];
  if (typeof entry === 'number') return { context: entry, cumulative: entry };
  if (entry && typeof entry === 'object') {
    return {
      context: typeof entry.context === 'number' ? entry.context : 0,
      cumulative: typeof entry.cumulative === 'number' ? entry.cumulative : 0,
    };
  }
  return { context: 0, cumulative: 0 };
}
/** 由 bridge/entry 在初始化时注入 bridge 能力 */
function wireEvents(h: typeof hooks): void {
  hooks = h;
}

/** 压缩动作统一走注入实现；未注入时安全降级，不能让点击按钮直接抛错。 */
function runCompaction(dir?: string): Promise<void> {
  if (!hooks.compaction) { console.warn('[Cuckoo Code] compaction 未注入，压缩动作被忽略'); return Promise.resolve(); }
  return hooks.compaction.runCompaction(dir);
}

function checkPendingCompact(): Promise<boolean> {
  return hooks.compaction ? hooks.compaction.checkPendingCompact() : Promise.resolve(false);
}

function checkPendingSwitchShare(): Promise<boolean> {
  return hooks.compaction ? hooks.compaction.checkPendingSwitchShare() : Promise.resolve(false);
}

function checkPendingTruncate(): Promise<boolean> {
  return hooks.compaction ? hooks.compaction.checkPendingTruncate() : Promise.resolve(false);
}

function checkPendingInit(): void {
  if (hooks.compaction) hooks.compaction.checkPendingInit();
}

let eventsBound = false;

/**
 * 「刷新技能与代理」按钮：让主进程重新扫描技能 + 代理目录，把最新清单发给 AI
 */
async function handleSendSkills() {
  const api = (window as any).electronAPI;
  if (!api || !api.refreshSkills) {
    showToast('接口不可用', 3000);
    return;
  }
  try {
    const result = await api.refreshSkills();
    if (!result || !result.success) {
      showToast('获取清单失败: ' + ((result && result.error) || '未知错误'), 3000);
      return;
    }
    const section = result.section || '';
    if (!section.trim()) {
      showToast('没有找到任何技能或代理', 3000);
      return;
    }
    // 注意：sendToChat 是 async，必须 await，否则恒为真值、误报成功
    const ok = await sendToChat(section, '技能与代理清单', undefined);
    if (!ok) {
      showToast('发送失败：未找到输入框', 3000);
      return;
    }
    showToast('已发送（技能 ' + (result.skillCount || 0) + ' 个 / 代理 ' + (result.agentCount || 0) + ' 个）', 2500);
  } catch (e: any) {
    showToast('发送失败: ' + e.message, 3000);
  }
}

/**
 * 「卡住了?点我」按钮：向 AI 发一句继续，催促其接着之前的工作
 */
async function handleManualParseDispatch() {
  if (!(await sendToChat('刚才卡住了请继续 爱你哦', '继续', undefined))) {
    showToast('发送失败：未找到输入框', 3000);
    return;
  }
  showToast('已发送：继续', 2500);
}

/**
 * 格式化 token 数：过万显示为「xxx万」，否则原样显示
 */
function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n >= 10000) {
    return (n / 10000).toFixed(2) + '万';
  }
  return String(Math.round(n));
}

/**
 * 刷新面板里的「对话 Token」显示
 * 数据来源：服务端 accumulated_token_usage（含 prompt+输出）；未收到时显示 0。
 */
function updateConversationTokenDisplay() {
  const countEl = document.getElementById('cuckoo-conv-token-count');
  const sid = getCurrentSessionId();
  const cached = sid ? getTokenForSession(sid) : { context: 0, cumulative: 0 };
  const serverAcc = (serverTokenUsage && typeof serverTokenUsage.accumulatedTokens === 'number')
    ? serverTokenUsage.accumulatedTokens : 0;
  // 显示优先级：本轮流式实时值 > 本会话缓存（上轮快照） > 服务端最近值
  const context = liveContext > 0 ? liveContext : (cached.context > 0 ? cached.context : serverAcc);
  const cumulative = cached.cumulative || 0;

  if (countEl) countEl.textContent = formatTokenCount(context);

  // 子代理窗口：仅更新本地 DOM，不参与跨窗口广播。
  // 子代理共享父窗口 localStorage，上报虽幂等，但流式期间每 500ms 触发
  // shell.ts 的 broadcastSystemTotal/broadcastWindowUsage 全窗口广播，纯属冗余开销。
  if (isSubagentWindow) return;

  const windowCum = getWindowCumulative();
  const todayCum = getTodayCumulative();
  // 签名去重：流式期间 context 高频变化，同值不重复触发跨窗口广播。
  // 必须含 window/today：壳页面 sb-window / sb-today 靠本通道更新，
  // 其它窗口消耗 token 时本窗口 context/cumulative 可能不变，漏推会导致这两项滞后。
  const sig = context + ':' + cumulative + ':' + windowCum + ':' + todayCum;
  if (sig === lastPushedTokenSig) return;
  lastPushedTokenSig = sig;
  try {
    (window as any).electronAPI.updateTokenUsage(
      context, cumulative, windowCum, todayCum, getRecentDaily(10)
    ).catch(() => {});
  } catch (_) {}
}

/** 供 bridge 在 URL 变化时调用：刷新当前会话的 token 显示 */
function refreshTokenForCurrentSession(): void {
  // 会话切换：清空实时值 + 去重签名，回落到新会话的缓存值
  liveContext = 0;
  serverTokenUsage = null;
  tokenSessionId = null;
  lastPushedTokenSig = '';
  updateConversationTokenDisplay();
}

// ========== 自动压缩上下文 ==========
// 配置：是否启用 + 阈值（单位：万 token）
let autoCompactEnabled = false;
let autoCompactThresholdWan = 80;
// 防止压缩过程中重复触发
let autoCompactTriggering = false;
// 上下文阈值自动切换窗口：配置（是否启用 + 阈值，单位万 token；默认关闭、10 万）
let contextSwitchEnabled = false;
let contextSwitchThresholdWan = 10;

/** 从 localStorage 读取自动压缩配置并同步到 UI */
function loadAutoCompactConfig() {
  try {
    const en = localStorage.getItem('cuckoo-auto-compact-enabled');
    const th = localStorage.getItem('cuckoo-auto-compact-threshold');
    autoCompactEnabled = en === '1';
    // 同样避免 "parseFloat() || 80"（0 会被丢弃）
    if (th !== null) { const v = parseFloat(th); if (Number.isFinite(v) && v > 0) autoCompactThresholdWan = v; }
  } catch (_) {}
  const enEl = document.getElementById('cuckoo-auto-compact-enabled');
  const thEl = document.getElementById('cuckoo-auto-compact-threshold');
  if (enEl) (enEl as any).checked = autoCompactEnabled;
  if (thEl) (thEl as any).value = autoCompactThresholdWan;
}

function loadContextSwitchConfig() {
  try {
    const en = localStorage.getItem('cuckoo-context-switch-enabled');
    const threshold = localStorage.getItem('cuckoo-context-switch-threshold');
    if (en !== null) contextSwitchEnabled = en === '1';
    if (threshold !== null) { const v = parseFloat(threshold); if (Number.isFinite(v) && v > 0) contextSwitchThresholdWan = v; }
  } catch (_) {}
}

/** 保存自动压缩配置 */
function saveAutoCompactConfig() {
  const enEl = document.getElementById('cuckoo-auto-compact-enabled');
  const thEl = document.getElementById('cuckoo-auto-compact-threshold');
  const enabled = !!(enEl && (enEl as any).checked);
  let th = thEl ? parseFloat((thEl as any).value) : 80;
  if (!Number.isFinite(th) || th <= 0) {
    showToast('阈值需为正数（万）', 3000);
    return;
  }
  autoCompactEnabled = enabled;
  autoCompactThresholdWan = th;
  try {
    localStorage.setItem('cuckoo-auto-compact-enabled', enabled ? '1' : '0');
    localStorage.setItem('cuckoo-auto-compact-threshold', String(th));
  } catch (_) {}
  if ((window as any).saveAutoCompactGlobal) {
    (window as any).saveAutoCompactGlobal(enabled, th);
  }
  showToast('自动压缩设置已保存：' + (enabled ? '开启，阈值 ' + th + ' 万' : '关闭'), 2500);
}

/**
 * 检查是否触发自动压缩
 * 数据源：state.serverTokenUsage.accumulatedTokens
 */
function checkAutoCompact() {
  loadAutoCompactConfig();
  loadContextSwitchConfig();
  if (isSubagentWindow) return;
  if (!autoCompactEnabled || autoCompactTriggering) return;
  const server = serverTokenUsage;
  if (!server || typeof server.accumulatedTokens !== 'number') return;
  const thresholdTokens = autoCompactThresholdWan * 10000;
  if (server.accumulatedTokens < thresholdTokens) return;
  // 触发
  autoCompactTriggering = true;
  console.log('[Cuckoo Compact] 自动触发：当前 ' + server.accumulatedTokens + ' >= 阈值 ' + thresholdTokens);
  showToast('Token 超阈值（' + autoCompactThresholdWan + '万），自动压缩中...', 4000);
  runCompaction(state.currentProjectDir || undefined).finally(() => {
    // 压缩会跳转页面；若未跳转（失败），重置标志允许下次重试
    autoCompactTriggering = false;
  });
}

const contextSwitchGate = createContextSwitchGate(async (sessionId) => {
  const api = (window as any).electronAPI;
  if (typeof api?.contextLimitHit !== 'function') { contextSwitchGate.reset(sessionId); return; }
  showToast('上下文达到阈值，准备切换窗口...', 4000);
  const result = await api.contextLimitHit();
  if (result?.reason === 'in-progress' || result?.reason === 'disabled' || result?.reason === 'not-in-group') contextSwitchGate.reset(sessionId);
  if (result?.success === false) {
    contextSwitchGate.reset(sessionId);
    showToast('窗口切换失败：' + (result.error || '请检查窗口组'), 4000);
  }
});

function checkContextSwitch(): boolean {
  loadContextSwitchConfig();
  if (isSubagentWindow || !tokenSessionId || tokenSessionId !== getCurrentSessionId()) return false;
  if (autoCompactTriggering) return false;
  try {
    return contextSwitchGate.check({ enabled: contextSwitchEnabled, threshold: contextSwitchThresholdWan }, serverTokenUsage?.accumulatedTokens, tokenSessionId);
  } catch (_) { return false; }
}

/**
 * 启动对话 token 显示 + 自动压缩检查（事件驱动）
 * 仅在收到成功回复事件时刷新 token 显示并检查自动压缩，
 * 避免失败/停止时因旧 token 值反复触发压缩。
 */
function startTokenCounter() {
  hooks.onInterceptedResponse?.((_text: string, meta: any) => {
    // 一轮回复完成：保留本轮最终 TPS（不清零），仅更新 token 统计。
    // 下一轮生成开始时由测速器内部自动重置。
    const currentSession = getCurrentSessionId();
    if (meta?.sessionId && currentSession && meta.sessionId !== currentSession) return;
    tokenSessionId = currentSession;
    serverTokenUsage = (meta && meta.tokenUsage) || null;
    // 按当前会话写入缓存（切回来时能显示该会话的值）
    const tokens = serverTokenUsage && serverTokenUsage.accumulatedTokens;
    if (typeof tokens === 'number') {
      liveContext = tokens; // 结束值即最新上下文
      const sid = getCurrentSessionId();
      if (sid) saveTokenForSession(sid, tokens);
    }
    updateConversationTokenDisplay();
  });
  // 任务空闲（工具循环结束 = 整轮任务真正结束）：
  //  - 检查自动压缩
  //  - 清空输出速度：否则状态栏会一直停留在上一轮的最终 TPS，让用户误以为还在生成
  hooks.onTaskIdle?.(() => {
    if (!checkContextSwitch()) checkAutoCompact();
    tpsMeter.reset();
    pushTps();
  });
  // 工具开始执行 = 模型本轮输出已结束（正在跑工具，未在出字）：
  // 清空输出速度，避免状态栏停留上一轮数值让用户误以为还在生成。
  hooks.onToolStart?.(() => {
    tpsMeter.reset();
    pushTps();
  });
  updateConversationTokenDisplay();

  // 输出速度（TPS）：订阅流式增量（思考 + 正文），实时计算并推送。
  // 生成中实时更新；finished 后测速器冻结最终值，pushTps 保留显示（不清零）。
  hooks.onStream?.((ev: any) => {
    try {
      // 思考阶段正文为空、只有 think；若只用 text 估算则思考时永远算不出速度（显示 -- t/s）。
      // 拼接 think + text：长度单调递增，不会误触发"新一轮"检测；estimateTokens 只看字符构成。
      // 注：平台提供 accumulatedTokens（精确路径）时本参数被忽略，故不受影响。
      const text = ((ev && ev.text) || '') + ((ev && ev.think) || '');
      const finished = !!(ev && ev.finished);
      // DeepSeek 提供 accumulatedTokens（权威）；其余平台为 null，回退估算
      const acc = ev && typeof ev.accumulatedTokens === 'number' ? ev.accumulatedTokens : null;
      tpsMeter.update(text, finished, acc);
      pushTps();
      // 实时上下文：流式中收到服务端 acc 就刷新底栏（仅显示，不写缓存/不累加）
      // 会话归属校验：SPA 切会话不会中断已发起的 fetch，旧会话的残余流帧仍在派发。
      // 若不带校验，A 会话的 acc 会被显示到 B 会话的底栏。流事件带 sessionId 时必须匹配当前会话。
      if (typeof acc === 'number' && acc > 0) {
        const streamSid = (ev && typeof ev.sessionId === 'string') ? ev.sessionId : null;
        const curSid = getCurrentSessionId();
        // 匹配放行；任一方缺失时放行（向后兼容：其它平台/旧 hook 不带 sessionId）
        const sameSession = !streamSid || !curSid || streamSid === curSid;
        if (sameSession) {
          liveContext = acc;
          const now = Date.now();
          if (finished || now - lastLiveRefreshAt >= 500) {
            lastLiveRefreshAt = now;
            updateConversationTokenDisplay();
          }
        }
      }
    } catch (_) { /* ignore */ }
  });
}

/**
 * 绑定覆盖层所有 UI 事件
 * 包括按钮点击、键盘快捷键、状态徽章点击等
 */
function bindEvents() {
  // 防止重复绑定（SPA 导航或 preload 重载时可能导致多次执行）
  if (eventsBound) return;
  eventsBound = true;

  // 随机长暂停：原生页面顶部悬浮条同步长暂停状态与倒计时
  onSendPause((info) => {
    updateMaskSendPause(info.active, info.durationMs, () => {
      cancelPendingSend();
    });
  });

  // ===== 左侧活动栏：标签页切换 =====
  const abItems = document.querySelectorAll('.cuckoo-ab-item');
  const tabPanels = document.querySelectorAll('.cuckoo-tab-panel');
  abItems.forEach((item) => {
    item.addEventListener('click', () => {
      const tab = (item as any).dataset.tab;
      if (!tab) return;
      // 切活动栏高亮
      abItems.forEach((i) => i.classList.remove('cuckoo-ab-active'));
      item.classList.add('cuckoo-ab-active');
      // 切内容面板
      tabPanels.forEach((p) => {
        if ((p as any).dataset.panel === tab) p.classList.add('cuckoo-tab-active');
        else p.classList.remove('cuckoo-tab-active');
      });
      // 切到"会话"时自动刷新列表
      if (tab === 'sessions') {
        try { renderSessions(); } catch (_) {}
      }
    });
  });

  // 从 localStorage 恢复延迟配置
  try {
    const savedMin = localStorage.getItem('cuckoo-send-delay-min');
    const savedMax = localStorage.getItem('cuckoo-send-delay-max');
    // 注意：不能用 "parseInt() || 默认值"——0 是有效值，会被 || 误判为假值丢弃
    if (savedMin !== null) { const v = parseInt(savedMin, 10); if (Number.isFinite(v) && v >= 0) state.sendDelayMin = v; }
    if (savedMax !== null) { const v = parseInt(savedMax, 10); if (Number.isFinite(v) && v >= 0) state.sendDelayMax = v; }
    // 同步到输入框（单位：秒）
    const minInput = document.getElementById('cuckoo-delay-min');
    const maxInput = document.getElementById('cuckoo-delay-max');
    if (minInput) (minInput as any).value = state.sendDelayMin / 1000;
    if (maxInput) (maxInput as any).value = state.sendDelayMax / 1000;
    // 随机长暂停（需求 115）：主进程广播会在后续覆盖，这里先恢复本页缓存值
    const pEn = localStorage.getItem('cuckoo-pause-enabled');
    if (pEn !== null) state.pauseEnabled = pEn === '1';
    const pChance = parseFloat(localStorage.getItem('cuckoo-pause-chance') || '');
    if (Number.isFinite(pChance)) state.pauseChance = Math.min(1, Math.max(0, pChance));
    const pMin = parseInt(localStorage.getItem('cuckoo-pause-min') || '', 10);
    if (Number.isFinite(pMin) && pMin >= 0) state.pauseMinMs = pMin;
    const pMax = parseInt(localStorage.getItem('cuckoo-pause-max') || '', 10);
    if (Number.isFinite(pMax) && pMax >= 0) state.pauseMaxMs = pMax;
  } catch (e) {}

  const minimizeBtn = document.getElementById('cuckoo-btn-minimize');
  const initBtn = document.getElementById('cuckoo-btn-init');
  const clearBtn = document.getElementById('cuckoo-btn-clear');

  minimizeBtn?.addEventListener('click', hideOverlay);
  initBtn?.addEventListener('click', handleInitProject);

  // 压缩上下文按钮
  const compactBtn = document.getElementById('cuckoo-btn-compact');
  compactBtn?.addEventListener('click', () => runCompaction(state.currentProjectDir || undefined));

  // 首次使用提示浮窗：初始化按钮（与右侧初始化项目逻辑一致）
  const firstInitBtn = document.getElementById('cuckoo-btn-first-init');
  firstInitBtn?.addEventListener('click', handleInitProject);

  // 首次使用提示浮窗：关闭按钮
  const firstCloseBtn = document.getElementById('cuckoo-btn-first-close');
  firstCloseBtn?.addEventListener('click', hideFirstTimeDialog);
  clearBtn?.addEventListener('click', () => {
    commandHistory.length = 0;
    renderHistory();
  });

  // 手动解析按钮
  const manualParseBtn = document.getElementById('cuckoo-btn-manual-parse');
  manualParseBtn?.addEventListener('click', handleManualParseDispatch);

  // 窗口管理按钮：打开浮动管理面板
  const windowManagerBtn = document.getElementById('cuckoo-btn-window-manager');
  windowManagerBtn?.addEventListener('click', () => {
    openWindowManager();
  });

  // MCP 按钮：打开 MCP 管理面板
  const mcpBtn = document.getElementById('cuckoo-btn-mcp');
  mcpBtn?.addEventListener('click', openMcpManager);

  // MCP 面板：关闭
  const mcpCloseBtn = document.getElementById('cuckoo-mcp-close');
  mcpCloseBtn?.addEventListener('click', closeMcpManager);

  // MCP 面板：刷新
  const mcpRefreshBtn = document.getElementById('cuckoo-mcp-refresh');
  mcpRefreshBtn?.addEventListener('click', renderMcpList);

  // MCP 面板：保存配置
  const mcpSaveBtn = document.getElementById('cuckoo-mcp-save');
  mcpSaveBtn?.addEventListener('click', () => handleMcpSave(sendToChat));

  // 浮动面板：新建窗口（不指定平台，让窗口显示平台选择页）
  const wmNewWindowBtn = document.getElementById('cuckoo-wm-new-window');
  wmNewWindowBtn?.addEventListener('click', async () => {
    try {
      await (window as any).electronAPI.createProfileWindow();
      showToast('已打开平台选择', 2200);
      await renderWindowList();
    } catch (err: any) {
      showToast('创建新窗口失败: ' + (err.message || err), 3000);
    }
  });

  // 浮动面板：关闭
  const wmCloseBtn = document.getElementById('cuckoo-wm-close');
  wmCloseBtn?.addEventListener('click', closeWindowManager);

  // 浮动面板：刷新列表
  const wmRefreshBtn = document.getElementById('cuckoo-wm-refresh');
  wmRefreshBtn?.addEventListener('click', renderWindowList);

  // 生成项目说明文档按钮
  const genDocBtn = document.getElementById('cuckoo-btn-gen-doc');
  genDocBtn?.addEventListener('click', () => handleGenerateDoc(sendToChat));

  // 沉浸式交流按钮
  const immersiveBtn = document.getElementById('cuckoo-btn-immersive');
  immersiveBtn?.addEventListener('click', async () => {
    const message = '现在你的任何疑问,或没有疑问的选择都需要和我确认 , 确认的方式是 你问一个问题我回答一个问题,然后你再问下一个问题, 最好给我选项, 也要给我个其他的选项, 谢谢 爱你哦';
    if (!(await sendToChat(message, '沉浸式交流', undefined))) {
      showToast('未找到输入框，请确保已打开聊天界面', 3000);
    } else {
      showToast('已发送沉浸式交流提示', 2200);
    }
  });

  // 刷新会话列表按钮
  const refreshSessionsBtn = document.getElementById('cuckoo-btn-refresh-sessions');
  refreshSessionsBtn?.addEventListener('click', renderSessions);

  // 设置弹窗：打开
  const settingsBtn = document.getElementById('cuckoo-btn-settings');
  settingsBtn?.addEventListener('click', openSettings);

  // 设置弹窗：关闭
  const settingsCloseBtn = document.getElementById('cuckoo-settings-close');
  settingsCloseBtn?.addEventListener('click', closeSettings);

  // 设置弹窗：保存
  const settingsSaveBtn = document.getElementById('cuckoo-settings-save');
  settingsSaveBtn?.addEventListener('click', saveSettings);

  // 设置弹窗：恢复默认
  const settingsResetBtn = document.getElementById('cuckoo-settings-reset');
  settingsResetBtn?.addEventListener('click', resetSettings);

  // 设置弹窗：发送技能清单
  const skillsSendBtn = document.getElementById('cuckoo-skills-send');
  skillsSendBtn?.addEventListener('click', handleSendSkills);

  // 悬浮球：可拖动 + 点击切换面板显隐
  const statusBadge = document.getElementById('cuckoo-status-badge');
  if (statusBadge) makeFabDraggable(statusBadge);
  statusBadge?.addEventListener('click', () => {
    const overlay = document.getElementById('cuckoo-overlay');
    if (!overlay) return;
    if (overlay.classList.contains('cuckoo-hidden')) {
      showOverlay();
    } else {
      hideOverlay();
    }
  });

  // 自动压缩 / 上下文切换：加载配置 + 绑定保存按钮
  loadAutoCompactConfig();
  loadContextSwitchConfig();
  const autoSaveBtn = document.getElementById('cuckoo-auto-compact-save');
  autoSaveBtn?.addEventListener('click', saveAutoCompactConfig);

  // 启动输入框 token 估算 + 自动压缩检查
  startTokenCounter();

  // 刷新后流程链：真截断段2（cuckoo-truncate）→ 窗口组切换段2（cuckoo-switch-share）
  //   → 压缩段2（cuckoo-compact）→ 分享页初始化段3。
  // 四者靠不同 URL flag 互斥，串联即可（各自未命中返回 false 交棒）。
  checkPendingTruncate().then((handled) => {
    if (handled) return;
    checkPendingSwitchShare().then((hs) => {
      if (hs) return;
      checkPendingCompact().then((h2) => {
        if (!h2) checkPendingInit();
      });
    });
  });

  // 键盘快捷键
  document.addEventListener('keydown', (e) => {
    // Ctrl+Shift+C 切换覆盖层显示
    if (e.ctrlKey && e.shiftKey && (e.key === 'C' || e.key === 'c')) {
      e.preventDefault();
      const overlay = document.getElementById('cuckoo-overlay');
      if (overlay) {
        if (overlay.classList.contains('cuckoo-hidden')) {
          showOverlay();
        } else {
          hideOverlay();
        }
      }
    }
    // Esc 隐藏覆盖层和窗口管理面板
    if (e.key === 'Escape') {
      hideOverlay();
      closeWindowManager();
      closeMcpManager();
      closeSettings();
      hideFirstTimeDialog();
    }
  });
}

// ========== 自动压缩（供 IPC：壳页面 Token 页调用） ==========
/** 读自动压缩配置（不解 DOM） */
function getAutoCompactConfig(): { enabled: boolean; threshold: number } {
  let enabled = false;
  let threshold = 80;
  try {
    enabled = localStorage.getItem('cuckoo-auto-compact-enabled') === '1';
    const th = localStorage.getItem('cuckoo-auto-compact-threshold');
    if (th !== null) { const v = parseFloat(th); if (Number.isFinite(v) && v > 0) threshold = v; }
  } catch (_) {}
  return { enabled, threshold };
}

/** 保存自动压缩配置（更新内存 + localStorage） */
function applyAutoCompactConfig(data: any): { success: boolean; error?: string; data?: any } {
  const enabled = !!(data && data.enabled);
  let th = data ? parseFloat(data.threshold) : 80;
  if (!Number.isFinite(th) || th <= 0) return { success: false, error: '阈值需为正数（万）' };
  autoCompactEnabled = enabled;
  autoCompactThresholdWan = th;
  try {
    localStorage.setItem('cuckoo-auto-compact-enabled', enabled ? '1' : '0');
    localStorage.setItem('cuckoo-auto-compact-threshold', String(th));
  } catch (err: any) {
    return { success: false, error: err.message };
  }
  return { success: true, data: { enabled, threshold: th } };
}

/** 手动触发压缩（调用压缩流程）
 *  @param dirFromMain 主进程传入的项目目录（优先于 overlay 内存 state，防刷新后丢失） */
function triggerCompaction(dirFromMain?: string): void {
  const dir = dirFromMain || state.currentProjectDir || undefined;
  runCompaction(dir).catch((e: any) => {
    console.error('[Cuckoo Code] 压缩失败:', e && e.message);
  });
}

export { bindEvents, wireEvents, refreshTokenForCurrentSession, setIsSubagentWindow, getAutoCompactConfig, applyAutoCompactConfig, triggerCompaction };
