/**
 * API transport 主进程运行时。
 *
 * 每个窗口（profile）一条独立对话历史；请求由主进程直接发出，
 * 不创建/不驱动 AI 网页，因此不会触发网页风控与 DOM 指纹链路。
 *
 * 工具调用：原生 OpenAI tool_calls → 现有 ToolRegistry，
 * 执行前走 ipc-guard（来源校验/workspace 信任/弹窗确认），不另开权限通道。
 */
import { readPrefs, getApiConnection } from '../app/ui-prefs.js';
import { abortWindowProcesses } from '../infra/process-tracker.js';
import { jsRunner } from '../tools/index.js';
import { resolveApiConfig } from './config.js';
import type { ApiConnectionPrefs } from '../app/ui-prefs.js';
import { streamChat, ApiRequestError, ApiTimeoutError, cancelChatTurn } from './client.js';
import type { ApiChatMessage, ApiToolCall, ApiUsage } from './client.js';
import { buildOpenAiTools, executeApiToolCall, formatToolCall } from './tool-loop.js';
import type { CuckooTurnState } from './cuckoo-js-loop.js';
import { buildApiSystemPrompt, buildCuckooApiSystemPrompt } from './system-prompt.js';
import { estimateJsonTokens, resolveContextBudget, splitTurns, trimMessagesToBudget, estimateMessageTokens, estimateTokens } from './context.js';
import type { ContextBudget } from './context.js';
import { buildExtractiveSummary, buildSummaryMessages, isSummaryMessage, mergeSummaryIntoSystem, planCompaction, SUMMARY_PREFIX, SUMMARY_OUTPUT_TOKENS, splitLeadingSystems } from './compaction.js';
import { loadApiSessionSnapshot, saveApiSession, clearApiSession, createApiSession, setActiveApiSession, deleteApiSession, listApiSessions, getActiveApiSessionId, deriveSessionTitle, pruneProfileAttachments, setApiSessionProjectDir, updateApiSessionTitle } from './session-store.js';
import { generateSessionTitle, sanitizeSessionTitle } from './session-title.js';
import { saveIncomingAttachments, materializeMessages } from './attachments.js';
import type { IncomingAttachment, StoredAttachment } from './attachments.js';
import type { ApiToolMode } from '../app/ui-prefs.js';

interface SessionState {
  sessionId: string;
  title: string;
  /** 标题来源：default=首条用户原文；auto=模型总结；manual=显式命名（自动标题不得覆盖） */
  titleSource: 'default' | 'auto' | 'manual';
  /**
   * 标题生成进度：none=未尝试；early=已在首个 assistant 文本时触发过；
   * final=整轮收尾已触发/已跳过（不再请求）。
   */
  titleStage: 'none' | 'early' | 'final';
  /** 标题请求序号：早/晚两段请求可能乱序返回，只有最新序号能写回 */
  titleSeq: number;
  createdAt: number;
  messages: ApiChatMessage[];
  controller: AbortController | null;
  /** 当前会话绑定的项目目录（持久化在会话快照里） */
  projectDir: string | null;
  /** native=OpenAI function calling；cuckoo-js=网页模型代码块协议 */
  toolMode: ApiToolMode;
  /** 当前在途 turn；新消息必须等旧 turn 收尾，避免旧 finally 污染新历史 */
  turn: Promise<void> | null;
  /** 新对话请求：等旧 turn 收尾后再清空历史，避免清空数组被旧 turn 继续 push */
  pendingReset: boolean;
  /** 当前 system message 的构建键；项目目录/自定义提示词变化时重建 */
  systemKey: string;
  /** 上游明确拒绝图片后置 true，后续回合不再反复发图/反复 400 */
  visionUnsupported: boolean;
  /** 触发图片降级的模型名；切换模型后自动解除，避免影响新的视觉模型 */
  visionUnsupportedModel?: string;
  /** 窗口关闭后旧 turn 仍可能收尾，禁止它再把快照写回磁盘 */
  disposed?: boolean;
  /** 累计 usage（网关返回才累计） */
  usageTotal: ApiUsage;
  /** 本用户轮是否已自动压缩过：同一轮最多压一次，防工具循环里连续摘要 */
  compactedThisTurn?: boolean;
  /** 本用户轮是否已提示过裁剪，避免工具循环里刷屏 */
  trimNoticeShown?: boolean;
}

export type ApiSendCode = 'empty' | 'not_configured' | 'request_failed' | 'stopped' | 'tools_disabled' | 'rounds_limit' | 'attachments_disabled' | 'mode_mismatch';

export interface ApiSendResult {
  success: boolean;
  error?: string;
  text?: string;
  code?: ApiSendCode;
}

const sessions = new Map<string, SessionState>();
const MAX_HISTORY_MESSAGES = 500;


function stateKey(ctx: any, sessionId: string): string {
  const profileId = ctx && ctx.profileId ? String(ctx.profileId) : '';
  const winId = ctx && ctx.win && ctx.win.id ? String(ctx.win.id) : '';
  return profileId + '#' + winId + '#' + sessionId;
}

function profileOf(ctx: any): string {
  return ctx && ctx.profileId ? String(ctx.profileId) : '';
}

/** 当前窗口连接配置的工具模式；坏配置/缺失默认 native，绝不误开实验分支。 */
function currentToolMode(ctx: any): ApiToolMode {
  try {
    const conn = getApiConnection(readPrefs(), profileOf(ctx));
    return conn && conn.toolMode === 'cuckoo-js' ? 'cuckoo-js' : 'native';
  } catch (_) {
    return 'native';
  }
}

/** 快照里是否有用户可见的历史；空会话可以在两种模式间安全转换。 */
function snapshotHasVisibleHistory(snap: any): boolean {
  if (!snap || !Array.isArray(snap.messages)) return false;
  return snap.messages.some((m: any) => m
    && !m.internal
    && (m.role === 'user' || m.role === 'assistant'));
}

function persist(ctx: any, state: CuckooTurnState): void {
  if (state.disposed) return; // 窗口已关闭：旧 turn 的收尾不得把快照重新写回磁盘
  const profileId = profileOf(ctx);
  if (!profileId) return;
  if (!state.title || state.title === '新对话') state.title = deriveSessionTitle(state.messages);
  const currentDir = ctx && ctx.sessionStore && ctx.sessionStore.state
    ? ctx.sessionStore.state.selectedProjectDir
    : state.projectDir;
  state.projectDir = currentDir || null;
  saveApiSession(profileId, state.messages, {
    sessionId: state.sessionId,
    title: state.title,
    titleSource: state.titleSource,
    createdAt: state.createdAt,
    usageTotal: state.usageTotal,
    projectDir: state.projectDir,
    toolMode: state.toolMode,
  });
}

/** 把项目目录同步到窗口 sessionStore，并通知壳页面顶栏与 harness 首屏。 */
function applyProjectDir(ctx: any, projectDir: string | null): void {
  const dir = projectDir || null;
  try {
    if (ctx && ctx.sessionStore && ctx.sessionStore.state) ctx.sessionStore.state.selectedProjectDir = dir;
  } catch (_) { /* ignore */ }
  try { if (ctx && ctx.harnessView && ctx.harnessView.webContents) ctx.harnessView.webContents.send('harness-event', { type: 'project-dir', dir }); } catch (_) { /* ignore */ }
  try { if (ctx && ctx.win && ctx.win.webContents) ctx.win.webContents.send('shell-project-dir', dir); } catch (_) { /* ignore */ }
}

function getState(ctx: any, sessionId?: string): SessionState {
  const profileId = profileOf(ctx);
  const sid = sessionId || getActiveApiSessionId(profileId);
  const key = stateKey(ctx, sid);
  let st = sessions.get(key);
  if (!st) {
    const snap = loadApiSessionSnapshot(profileId, sid);
    st = {
      sessionId: sid,
      title: snap ? snap.title : '新对话',
      titleSource: snap && snap.titleSource === 'manual' ? 'manual' : (snap && snap.titleSource === 'auto' ? 'auto' : 'default'),
      // 重启后不再补标题：auto/manual 视为已完成，避免每次开窗口都重复请求。
      titleStage: snap && (snap.titleSource === 'auto' || snap.titleSource === 'manual') ? 'final' : 'none',
      titleSeq: 0,
      createdAt: snap ? snap.createdAt : Date.now(),
      messages: snap ? snap.messages : [],
      controller: null,
      projectDir: snap ? (snap.projectDir || null) : null,
      // 空会话没有协议历史，可以安全跟随当前设置；有历史则必须沿用快照模式。
      toolMode: snapshotHasVisibleHistory(snap)
        ? ((snap && snap.toolMode) || 'native')
        : currentToolMode(ctx),
      turn: null,
      pendingReset: false,
      systemKey: '',
      visionUnsupported: false,
      visionUnsupportedModel: '',
      usageTotal: snap && snap.usageTotal ? { ...snap.usageTotal } : {},
    };
    sessions.set(key, st);
  }
  return st;
}

function emit(ctx: any, payload: any): void {
  try {
    const hv = ctx && ctx.harnessView;
    if (!hv || !hv.webContents || hv.webContents.isDestroyed()) return;
    hv.webContents.send('harness-event', payload);
  } catch (_) { /* ignore */ }
}

/** 消息正文可能是字符串或多段 content parts；标题只取纯文本。 */
function messageText(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part: any) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part: any) => part.text)
    .join('');
}

/** 首条用户可见消息（跳过技能/计划隐藏指令），用于标题总结。 */
function firstVisibleUserText(st: SessionState): string {
  for (const m of st.messages) {
    if (!m || m.role !== 'user' || (m as any).internal) continue;
    const text = String((m as any).displayText || messageText(m.content) || '')
      .replace(/^\[附件\s*\d+\s*个\]\s*/, '')
      .trim();
    if (text) return text;
  }
  return '';
}

/** 最近一条有正文的助手回复；工具中间轮的空正文会被跳过。 */
function latestAssistantText(st: SessionState): string {
  for (let i = st.messages.length - 1; i >= 0; i--) {
    const m = st.messages[i];
    if (!m || m.role !== 'assistant') continue;
    const text = String((m as any).displayText || messageText(m.content) || '').trim();
    if (text) return text;
  }
  return '';
}

/**
 * 用模型生成一次会话标题（≤12 字）。
 *
 * 两段式触发，解决「长任务要等整轮跑完才有标题」：
 *  - early：首个有正文的 assistant 文本出现时触发，长任务也能尽早拿到标题；
 *  - final：整轮收尾时兜底触发（early 已成功则不再请求）。
 *
 * 并发防护：early/final 可能同时在途，用 titleSeq 递增序号判定，只有最新一次结果能写回。
 * manual（nameConversation 显式命名）永远优先，自动标题一律不覆盖。
 * 后台执行、失败静默，绝不阻塞或影响主对话。
 */
function maybeAutoSessionTitle(
  ctx: any,
  st: SessionState,
  config: any,
  stage: 'early' | 'final' = 'final',
  conversationId?: string,
): void {
  // titleStage 已完整表达「是否还需生成」；manual 保护单独保留：nameConversation
  // 可能在同一轮工具执行中途把标题锁成 manual，此后不得再被自动标题覆盖。
  if (st.disposed || st.titleSource === 'manual' || !config) return;
  if (stage === 'early') {
    // early 只在从未尝试过、且仍是默认标题时尝试一次
    if (st.titleStage !== 'none' || st.titleSource !== 'default') return;
  } else if (st.titleStage === 'final') {
    return; // 已收尾（含 early 成功），不再重复请求
  }
  const firstUser = firstVisibleUserText(st);
  const assistant = latestAssistantText(st);
  if (!firstUser || !assistant) {
    // final 缺料也要落定，避免后续每轮反复尝试
    if (stage === 'final') st.titleStage = 'final';
    return;
  }
  const profileId = profileOf(ctx);
  if (!profileId) return;
  st.titleStage = stage;
  const seq = ++st.titleSeq;
  const sessionId = st.sessionId;
  generateSessionTitle({ config, firstUser, assistant, conversationId })
    .then((title) => {
      // 迟到/已销毁：不得改任何状态（新请求已接管 stage 与 seq）
      if (st.disposed || seq !== st.titleSeq) return;
      // 已显式命名：不覆盖标题，也不再回退 stage（manual 后不会再自动生成）
      if (st.titleSource === 'manual') return;
      if (!title) {
        // 空标题（模型输出不可用）：final 空标题会把 stage 锁死，必须回退以便下轮重试；
        // early 空标题时 stage='early'，final 天然还能再试。
        if (stage === 'final') st.titleStage = 'early';
        return;
      }
      st.title = title;
      st.titleSource = 'auto';
      // early 成功仍保持 'early'：整轮收尾时用完整首轮问答再校正一次（early 只看到
      // 第一个中间文本，信息不全）；final 成功才落定 'final'，避免每轮重复请求。
      st.titleStage = stage === 'early' ? 'early' : 'final';
      if (!updateApiSessionTitle(profileId, sessionId, title, 'auto')) return;
      emit(ctx, { type: 'api-session-title', sessionId, title });
    })
    .catch(() => {
      // 标题只是列表装饰，失败不影响对话；但必须允许后续重试：
      // 请求前已把 stage 置为本次的 stage。若本次是 final 且失败，stage 停在 'final'
      // 会被 final 闸门永久挡住（原 titlePending 复位后下轮还能重试）。
      // early 失败时 stage='early'，final 天然还能再试，无需处理。
      if (seq === st.titleSeq && stage === 'final') st.titleStage = 'early';
    });
}

function parseToolArguments(raw: any): any {
  if (raw && typeof raw === 'object') return raw;
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch (_) {
    return {};
  }
}

/**
 * API 模式下 nameConversation 必须写 API 会话库，不能落到网页 sessionStore。
 * 成功后标记 manual，后续自动标题不再覆盖。
 */
function applyConversationTitle(ctx: any, st: SessionState, call: ApiToolCall): { success: boolean; output: string; error?: string } {
  const args = parseToolArguments(call && call.function ? call.function.arguments : null);
  const title = sanitizeSessionTitle(args && args.title);
  if (!title) return { success: false, output: 'ERROR: 标题为空', error: '标题为空' };
  st.title = title;
  st.titleSource = 'manual';
  const profileId = profileOf(ctx);
  if (profileId) updateApiSessionTitle(profileId, st.sessionId, title, 'manual');
  emit(ctx, { type: 'api-session-title', sessionId: st.sessionId, title });
  return { success: true, output: '已设置会话标题：' + title };
}

function ensureSystemMessage(state: SessionState, prompt: string, key: string): void {
  // 理论上摘要永远在首条 system 之后；坏了也不能把摘要当基础提示词替换掉。
  if (state.messages.length > 0 && isSummaryMessage(state.messages[0])) {
    state.messages.unshift({ role: 'system', content: prompt });
    state.systemKey = key;
    return;
  }
  if (state.messages.length > 0 && state.messages[0].role === 'system' && state.systemKey === key) return;
  if (state.messages.length > 0 && state.messages[0].role === 'system') {
    state.messages[0] = { role: 'system', content: prompt };
  } else {
    state.messages.unshift({ role: 'system', content: prompt });
  }
  state.systemKey = key;
}

/**
 * 按上下文预算裁剪历史，只从 user 边界切，避免把 assistant(tool_calls) 与 tool
 * 结果切成孤儿。长度上限只是防御性兜底，不是主要裁剪依据。
 */
function trimHistory(state: { messages: ApiChatMessage[] }, budget: number): void {
  if (state.messages.length > MAX_HISTORY_MESSAGES) {
    // 摘要消息也是 system，不能按“只留第一条 system”裁掉。
    const { systems, body } = splitLeadingSystems(state.messages);
    const capacity = Math.max(1, MAX_HISTORY_MESSAGES - systems.length);
    // 只从 user 边界切；按条数硬 slice 可能把 assistant(tool_calls) 和 tool 切开，
    // 请求会因孤儿 tool 直接 400。一轮都放不下时宁可超条数，也不制造非法历史。
    const turns = splitTurns(body);
    let firstKept = turns.length;
    let kept = 0;
    for (let i = turns.length - 1; i >= 0; i--) {
      if (kept + turns[i].length > capacity) break;
      kept += turns[i].length;
      firstKept = i;
    }
    if (turns.length > 0 && firstKept < turns.length) {
      state.messages = [...systems, ...([] as ApiChatMessage[]).concat(...turns.slice(firstKept))];
    } else if (turns.length > 0 && body.length > capacity) {
      // 正常路径最后一轮是新 user，至少能放下一条；此分支只防御“最后一轮本身超上限”的异常历史：
      // 保留全部完整轮，宁可超条数，也不在这里切出孤儿工具消息。
      state.messages = [...systems, ...([] as ApiChatMessage[]).concat(...turns)];
    }
  }
  if (budget > 0) state.messages = trimMessagesToBudget(state.messages, budget);
}

/**
 * 裁剪历史并把“丢了多少条”显式告诉用户。
 * 旧实现静默丢最旧轮次，用户只会看到对话突然变短，不知道任务上下文已经缺失。
 */
function trimHistoryWithNotice(
  ctx: any,
  state: { messages: ApiChatMessage[]; trimNoticeShown?: boolean },
  budget: number,
  compacted: boolean,
  reason: 'budget' | 'count' = 'budget',
): void {
  const before = state.messages.length;
  // 条数上限是硬上限；即使调用方没显式传 count（cuckoo-js 的通用裁剪入口），
  // 只要裁剪前已经超过 500 条，提示就必须说“条数上限”，不能误报成上下文窗口超限。
  const overCount = before > MAX_HISTORY_MESSAGES;
  trimHistory(state, budget);
  const dropped = before - state.messages.length;
  if (dropped <= 0) return;
  if (state.trimNoticeShown) return;
  state.trimNoticeShown = true;
  const text = (reason === 'count' || overCount)
    ? '历史消息超过 ' + MAX_HISTORY_MESSAGES + ' 条上限，已丢弃 ' + dropped
      + ' 条较早消息（可能含工具结果），任务可能不完整。请新建对话，或把任务拆小。'
    : (compacted ? '压缩后上下文仍超限' : '上下文超限') + '，已丢弃 ' + dropped
      + ' 条较早消息（可能含工具结果），任务可能不完整。可在“API 设置”里调大上下文窗口，或把任务拆小。';
  emit(ctx, { type: 'notice', text });
}

const SUMMARY_TIMEOUT_MS = 300000;
const SUMMARY_MAX_CHARS = 12000;

/** 把摘要文本落成一条 system 消息，替换旧轮次并持久化。 */
function installCompactionSummary(
  ctx: any,
  state: SessionState,
  plan: NonNullable<ReturnType<typeof planCompaction>>,
  text: string,
  headline: string,
  extra = '',
): void {
  const summaryMessage: ApiChatMessage = {
    role: 'system',
    compaction: 'summary',
    content: SUMMARY_PREFIX + '\n' + text
      + '\n（更早的原文已压缩；最近 ' + plan.recentTurns + ' 轮保留原文）',
  };
  const { systems } = splitLeadingSystems(state.messages);
  const baseSystems = systems.filter((m) => !isSummaryMessage(m));
  state.messages = [...baseSystems, summaryMessage, ...plan.recentMessages];
  state.compactedThisTurn = true;
  persist(ctx, state);
  const after = Math.max(0, plan.totalTokens - plan.oldTokens + estimateTokens(text));
  emit(ctx, {
    type: 'notice',
    text: headline + '：' + plan.oldTurns + ' 轮旧对话（约 '
      + plan.oldTokens + ' → ' + after + ' tokens），最近 ' + plan.recentTurns + ' 轮保留原文。' + extra,
  });
}

/**
 * 接近预算时把旧轮次摘要掉。成功返回 true；失败/关闭/不满足阈值返回 false，
 * 由调用方继续走原来的裁剪逻辑，保证本轮请求不会被摘要故障阻断。
 */
async function maybeCompactContext(
  ctx: any,
  state: SessionState,
  opts: ApiRuntimeOptions,
  signal: AbortSignal,
): Promise<boolean> {
  if (opts.toolMode !== 'native' || opts.connection.autoCompact === false) return false;
  if (state.compactedThisTurn) return false;
  const plan = planCompaction(state.messages, { inputBudget: opts.budget.inputBudget });
  if (!plan) return false;

  emit(ctx, { type: 'status', text: '上下文接近上限，正在压缩旧对话…', busy: true });
  try {
    const contextWindow = Math.max(8192, Number(opts.connection.contextWindow) || 8192);
    const summaryOutput = Math.max(1024, Math.min(SUMMARY_OUTPUT_TOKENS, Math.floor(contextWindow * 0.25)));
    const result = await streamChat({
      config: opts.config,
      messages: buildSummaryMessages(plan, contextWindow),
      signal,
      maxOutputTokens: summaryOutput,
      timeoutMs: SUMMARY_TIMEOUT_MS,
      usageReporting: 'off',
    });
    // 用户在摘要请求期间点了“停止”：streamChat 可能因 finish_reason 后主动 cancel reader
    // 而正常返回（不抛 AbortError）。此时若继续落盘，会把用户已放弃的历史悄悄改掉。
    if (signal.aborted) return false;
    const text = String(result.text || '').trim().slice(0, SUMMARY_MAX_CHARS);
    if (text.length < 40) {
      throw new Error(result.finishReason === 'length' ? '摘要输出被截断且内容不足' : '模型未返回摘要正文');
    }
    installCompactionSummary(
      ctx,
      state,
      plan,
      text,
      '已自动压缩模型摘要',
      result.finishReason === 'length' ? ' 摘要达到输出上限，可能不完整。' : '',
    );
    emit(ctx, { type: 'status', text: '模型思考中…', busy: true });
    return true;
  } catch (err: any) {
    if (signal.aborted) return false;
    // 纯思考模型可能把预算烧在 reasoning 上、正文为空；用本地抽取摘要兜底，
    // 不能直接退回“丢最旧轮次”，否则长任务会悄悄丢掉关键路径和未完成项。
    const fallback = buildExtractiveSummary(plan);
    installCompactionSummary(
      ctx,
      state,
      plan,
      fallback,
      '模型摘要失败，已用本地抽取摘要',
      ' 模型错误：' + ((err && err.message) || String(err)),
    );
    emit(ctx, { type: 'status', text: '模型思考中…', busy: true });
    return true;
  }
}

/**
 * 补齐中断轮里缺失的 tool 结果。
 * OpenAI 要求每个 assistant.tool_calls 后面都有对应 tool 消息；停止/异常时
 * 缺一条就会让下一轮请求 400，所以这里统一补 cancelled，而不是只回滚内存。
 */
export function fillMissingToolResults(
  messages: ApiChatMessage[],
  assistant: ApiChatMessage | null,
  calls: ApiToolCall[],
  completedIds: Set<string>,
): void {
  if (!assistant || !Array.isArray(calls) || calls.length === 0) return;
  if (!messages.includes(assistant)) return;
  for (const call of calls) {
    if (!call || !call.id || completedIds.has(call.id)) continue;
    messages.push({ role: 'tool', tool_call_id: call.id, content: 'ERROR: cancelled' });
  }
}

interface ApiRuntimeOptions {
  success: true;
  config: any;
  connection: ApiConnectionPrefs;
  toolsEnabled: boolean;
  maxToolRounds: number;
  tools: any[];
  budget: ContextBudget;
  systemPrompt: string;
  systemKey: string;
  toolsTokens: number;
  toolMode: ApiToolMode;
}

function readOptions(ctx: any): ApiRuntimeOptions | { success: false; error: string } {
  const prefs = readPrefs();
  const conn = getApiConnection(prefs, ctx && ctx.profileId ? String(ctx.profileId) : '');
  const cfg = resolveApiConfig(conn);
  if (!cfg.success) return cfg;

  const toolMode: ApiToolMode = conn.toolMode === 'cuckoo-js' ? 'cuckoo-js' : 'native';
  // cuckoo-js 绝不能把 native tools 发给网页模型：Quick 会直接拒绝。
  const tools = toolMode === 'native' && conn.toolsEnabled !== false ? buildOpenAiTools() : [];
  const toolsTokens = estimateJsonTokens(tools);
  const budget = resolveContextBudget({
    contextWindow: conn.contextWindow,
    maxOutputTokens: conn.maxOutputTokens,
    toolsTokens,
  });
  const selectedDir = (ctx && ctx.sessionStore && ctx.sessionStore.state && ctx.sessionStore.state.selectedProjectDir)
    || process.cwd();
  // 规则/技能/记忆/MCP 变化后不能继续复用旧 system message。把构建结果指纹
  // 放进 key，内容变了就替换 system，确保每次请求都吃到最新注入。
  const systemPrompt = toolMode === 'cuckoo-js'
    ? buildCuckooApiSystemPrompt({ selectedDir: String(selectedDir), customSystemPrompt: conn.systemPrompt })
    : buildApiSystemPrompt({ selectedDir: String(selectedDir), customSystemPrompt: conn.systemPrompt });
  const systemKey = toolMode + '\n' + String(selectedDir) + '\n' + String(conn.systemPrompt || '') + '\n' + systemPrompt.length + ':' + promptHash(systemPrompt);
  return {
    success: true,
    config: cfg.config,
    connection: conn,
    toolsEnabled: conn.toolsEnabled !== false,
    maxToolRounds: conn.maxToolRounds,
    tools,
    budget,
    systemPrompt,
    systemKey,
    toolsTokens,
    toolMode,
  };
}

/** 轻量 FNV-1a 指纹：只用于判断 system prompt 是否变化 */
function promptHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function formatError(err: any): string {
  if (err instanceof ApiTimeoutError) return err.message;
  if (err instanceof ApiRequestError) return err.message;
  return 'API 请求失败：' + ((err && err.message) || String(err));
}

function abortWindowWork(windowId: number | null): void {
  if (windowId === null) return;
  try { abortWindowProcesses(windowId); } catch (_) { /* ignore */ }
  try { if (jsRunner && typeof jsRunner.abortAll === 'function') jsRunner.abortAll(windowId); } catch (_) { /* ignore */ }
}

/** 新对话/关窗后，旧 turn 的流式与工具事件不得再画进新界面 */
function uiDropped(state: CuckooTurnState): boolean {
  return !!(state.disposed || state.pendingReset);
}

function abortRunningWork(ctx: any): void {
  const winId = ctx && ctx.win && !ctx.win.isDestroyed() ? ctx.win.id : null;
  abortWindowWork(winId);
}

/**
 * 导出主进程磁盘快照里的用户/助手正文，供 harness 页面在重启后恢复 UI。
 * 不返回 system / tool / tool_calls；模型上下文仍在主进程，UI 只负责显示。
 */
export function getApiHistory(ctx: any): {
  success: boolean;
  items: Array<{ t: 'user' | 'assistant'; text: string; think?: string }>;
  sessionId: string;
  title: string;
} {
  const st = getState(ctx);
  const items: Array<{ t: 'user' | 'assistant'; text: string; think?: string }> = [];
  for (const m of st.messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    // cuckoo-js 的工具轮 assistant/工具结果属于内部上下文，不能显示成用户气泡。
    if ((m as any).internal) continue;
    // 用户消息的 content 可能包含隐藏的技能/计划指令；displayText 是气泡里真正展示的文本。
    // cuckoo-js 的 assistant 消息也可能带代码块，displayText 只给他可见的正文。
    let text = typeof (m as any).displayText === 'string' ? String((m as any).displayText) : '';
    if (!text) {
      if (typeof m.content === 'string') {
        text = m.content;
      } else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part && part.type === 'text' && typeof part.text === 'string') text += part.text;
        }
      }
    }
    text = text.trim();
    if (!text && m.attachments && m.attachments.length) text = '[附件 ' + m.attachments.length + ' 个]';
    const think = typeof (m as any).think === 'string' ? String((m as any).think).trim() : '';
    if (text || think) items.push({ t: m.role, text, ...(think ? { think } : {}) });
  }
  return { success: true, items: items.slice(-200), sessionId: st.sessionId, title: st.title };
}

/**
 * 从指定 user 消息处物理截断模型上下文；用于 API 模式编辑旧消息后“从此处重发”。
 * 传的是“从后往前第 N 条 user”（0 = 最后一条），这样即使 UI 历史缺少更早的前缀，
 * 也不会把目标消息错位；system 始终保留，target 及其后的 assistant/tool 全部删除。
 * @param userIndexFromEnd 目标 user 从末尾算起的序号，0 开始
 */
export function truncateApiHistory(ctx: any, userIndexFromEnd: number): {
  success: boolean;
  removed?: number;
  remaining?: number;
  error?: string;
} {
  const st = getState(ctx);
  const fromEnd = Number.isInteger(userIndexFromEnd) && userIndexFromEnd >= 0 ? userIndexFromEnd : -1;
  if (fromEnd < 0) return { success: false, error: 'bad-index' };
  const system = st.messages.filter((m) => m.role === 'system' && !isSummaryMessage(m));
  const nonSystem = st.messages.filter((m) => m.role !== 'system');
  let seen = 0;
  let cut = -1;
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    if (nonSystem[i].role !== 'user' || (nonSystem[i] as any).internal) continue;
    if (seen === fromEnd) { cut = i; break; }
    seen++;
  }
  if (cut < 0) return { success: false, error: 'user-not-found' };
  const removed = nonSystem.length - cut;
  const kept = nonSystem.slice(0, cut);
  st.messages = [...system, ...kept];
  persist(ctx, st);
  return { success: true, removed, remaining: kept.length };
}

/**
 * 从 harness localStorage 历史导入一次旧对话。
 * 只导入用户/助手正文，工具卡与思考内容不进入模型上下文；
 * 若磁盘会话已有两条以上用户消息，说明快照更新，放弃导入避免覆盖。
 */
export function importApiHistory(ctx: any, items: any[]): { success: boolean; imported: boolean; count?: number } {
  const st = getState(ctx);
  const existing = st.messages;
  const existingUsers = existing.filter((m) => m.role === 'user' && !(m as any).internal).length;
  // 后端已有用户消息就说明这份快照已在正常使用；再导入本地旧历史会把同一句
  // 用户话重复插到上下文前面（实测出现两遍“你好”），只允许纯空快照迁移。
  if (existingUsers > 0) return { success: true, imported: false };
  const mapped: ApiChatMessage[] = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || (item.t !== 'user' && item.t !== 'assistant')) continue;
    const text = String(item.text == null ? '' : item.text).trim();
    if (!text) continue;
    mapped.push({ role: item.t, content: text.length > 6000 ? text.slice(0, 6000) + '\n…[历史记录已截断]' : text, displayText: text });
  }
  if (!mapped.length) return { success: true, imported: false };
  const system = existing.find((m) => m.role === 'system' && !isSummaryMessage(m));
  const extra = existing.filter((m) => m.role !== 'system');
  st.messages = [
    ...(system ? [system] : []),
    ...mapped.slice(-80),
    ...extra,
  ].slice(-MAX_HISTORY_MESSAGES);
  persist(ctx, st);
  return { success: true, imported: true, count: mapped.length };
}

/** 停掉当前 turn 并等它收尾；切换/新建会话前必须做，避免旧 turn 往新会话 push。 */
async function settleTurn(ctx: any, state: SessionState): Promise<void> {
  if (state.controller) {
    try { state.controller.abort(); } catch (_) { /* ignore */ }
  }
  abortRunningWork(ctx);
  const turn = state.turn;
  if (turn) {
    try { await turn; } catch (_) { /* ignore */ }
  }
  state.controller = null;
}

/** 新对话：新建一份空会话并切换 active，旧会话保留可回看。 */
export async function startNewApiSession(ctx: any): Promise<{ success: boolean; sessionId?: string; title?: string; error?: string }> {
  const profileId = profileOf(ctx);
  if (!profileId) return { success: false, error: 'no-profile' };
  try {
    const current = getState(ctx);
    await settleTurn(ctx, current);
    const currentDir = ctx && ctx.sessionStore && ctx.sessionStore.state ? ctx.sessionStore.state.selectedProjectDir : current.projectDir;
    const sessionId = createApiSession(profileId, { projectDir: currentDir || null, toolMode: currentToolMode(ctx) });
    const st = getState(ctx, sessionId);
    applyProjectDir(ctx, st.projectDir || currentDir || null);
    emit(ctx, { type: 'usage', total: {} });
    emit(ctx, { type: 'api-session', sessionId, title: st.title });
    return { success: true, sessionId, title: st.title };
  } catch (err: any) {
    return { success: false, error: (err && err.message) || '新建会话失败' };
  }
}

/** 切换 active 会话；旧会话已由 persist 落盘，新会话从磁盘加载。 */
export async function selectApiSession(ctx: any, sessionId: string): Promise<{ success: boolean; sessionId?: string; title?: string; error?: string }> {
  const profileId = profileOf(ctx);
  if (!profileId || !sessionId) return { success: false, error: 'no-session' };
  const list = listApiSessions(profileId);
  const targetMeta = list.sessions.find((s) => s.id === sessionId);
  if (!targetMeta) return { success: false, error: '会话不存在' };
  const targetSnap = loadApiSessionSnapshot(profileId, sessionId);
  // 快照比索引更权威：极少数“快照已写、索引还没更新”的崩溃窗口里，
  // 索引会把新模式误判成 native，导致刚创建好的 cuckoo 会话选不回去。
  const targetMode: ApiToolMode = (targetSnap && targetSnap.toolMode)
    || targetMeta.toolMode
    || 'native';
  // 空会话没有历史可污染，允许直接切过去并跟随当前模式；有历史才必须协议一致。
  if (snapshotHasVisibleHistory(targetSnap) && targetMode !== currentToolMode(ctx)) {
    return { success: false, error: '该会话使用另一种工具模式，请新建对话或先切回对应模式' };
  }
  const current = getState(ctx);
  if (current.sessionId === sessionId) return { success: true, sessionId, title: current.title };
  try {
    await settleTurn(ctx, current);
    if (!setActiveApiSession(profileId, sessionId)) return { success: false, error: '会话不存在' };
    const st = getState(ctx, sessionId);
    const currentDir = ctx && ctx.sessionStore && ctx.sessionStore.state ? ctx.sessionStore.state.selectedProjectDir : current.projectDir;
    const dir = st.projectDir || currentDir || null;
    if (!st.projectDir && dir) {
      st.projectDir = dir;
      setApiSessionProjectDir(profileId, sessionId, dir);
    }
    applyProjectDir(ctx, dir);
    sessionStateCleanup(ctx, current.sessionId, false);
    emit(ctx, { type: 'usage', total: { ...st.usageTotal } });
    emit(ctx, { type: 'api-session', sessionId, title: st.title });
    emit(ctx, { type: 'status', text: '就绪', busy: false });
    emit(ctx, { type: 'ai-state', generating: false });
    emit(ctx, { type: 'task-idle' });
    return { success: true, sessionId, title: st.title };
  } catch (err: any) {
    return { success: false, error: (err && err.message) || '切换会话失败' };
  }
}

/** 删除会话；删 active 时自动切到最近一份，并清理孤儿附件。 */
export async function removeApiSession(ctx: any, sessionId: string): Promise<{ success: boolean; activeSessionId?: string; error?: string }> {
  const profileId = profileOf(ctx);
  if (!profileId || !sessionId) return { success: false, error: 'no-session' };
  const list = listApiSessions(profileId);
  if (!list.sessions.some((s) => s.id === sessionId)) return { success: false, error: '会话不存在' };
  const current = getState(ctx);
  try {
    if (current.sessionId === sessionId) await settleTurn(ctx, current);
    const active = deleteApiSession(profileId, sessionId, currentToolMode(ctx));
    sessionStateCleanup(ctx, sessionId, false);
    const st = getState(ctx, active);
    if (current.sessionId === sessionId) {
      const currentDir = current.projectDir || (ctx && ctx.sessionStore && ctx.sessionStore.state ? ctx.sessionStore.state.selectedProjectDir : null);
      const dir = st.projectDir || currentDir || null;
      if (!st.projectDir && dir) {
        st.projectDir = dir;
        setApiSessionProjectDir(profileId, active, dir);
      }
      applyProjectDir(ctx, dir);
    }
    emit(ctx, { type: 'usage', total: { ...st.usageTotal } });
    emit(ctx, { type: 'api-session', sessionId: active, title: st.title });
    return { success: true, activeSessionId: active };
  } catch (err: any) {
    return { success: false, error: (err && err.message) || '删除会话失败' };
  }
}

/** 清理某个 session 的内存态；disposed=true 时禁止旧 turn 回写。 */
function sessionStateCleanup(ctx: any, sessionId: string, disposed: boolean): void {
  const key = stateKey(ctx, sessionId);
  const st = sessions.get(key);
  if (st) {
    if (disposed) st.disposed = true;
    sessions.delete(key);
  }
}

/** 清空某个窗口的 API 对话历史（兼容旧入口；新对话应走 startNewApiSession）。 */
export function resetApiSession(ctx: any): void {
  const st = getState(ctx);
  // stop 会把 controller 置空但旧 turn 仍在收尾；此时不能立刻清空历史，
  // 否则旧 turn 仍可能把 tool 结果 push 回来，形成没有 assistant 的孤儿 tool 消息。
  const hadActive = !!st.controller || !!st.turn;
  if (st.controller) {
    try { st.controller.abort(); } catch (_) { /* ignore */ }
  }
  if (st.turn) {
    // 有在途 turn：等它的 finally 统一清空，避免旧 turn 在清空后继续 push tool 结果
    st.pendingReset = true;
  } else {
    st.messages = [];
  }
  st.systemKey = '';
  st.visionUnsupported = false;
  st.visionUnsupportedModel = '';
  st.usageTotal = {};
  st.title = '新对话';
  st.titleSource = 'default';
  st.titleStage = 'none';
  st.titleSeq++;
  clearApiSession(profileOf(ctx));
  st.controller = null;
  abortRunningWork(ctx);
  emit(ctx, { type: 'usage', total: {} });
  if (hadActive) emit(ctx, { type: 'retry-state', state: 'cancelled' });
}

/** 窗口关闭/销毁时彻底释放：中止在途请求 + 杀工具进程 + 删除 Map 条目 */
export function disposeApiSession(profileId: string, windowId: number | null): void {
  if (windowId === null) return;
  const prefix = String(profileId) + '#' + String(windowId) + '#';
  for (const [key, st] of sessions) {
    if (key !== prefix && !key.startsWith(prefix)) continue;
    st.disposed = true;
    if (st.controller) {
      try { st.controller.abort(); } catch (_) { /* ignore */ }
    }
    sessions.delete(key);
  }
  abortWindowWork(windowId);
}

/** 停止某个窗口正在进行的 API 请求/工具 */
export function stopApiSession(ctx: any): void {
  const st = getState(ctx);
  // cuckoo-js 的网页回合不在本机：先显式通知网关点网页停止按钮。
  // 只依赖 fetch abort 时，部分 Electron 运行时不会及时关闭网关侧连接，
  // 用户会看到 Cuckoo Code 已停、但 Quick 网页还在生成。
  if (st.toolMode === 'cuckoo-js') {
    try {
      const conn = getApiConnection(readPrefs(), profileOf(ctx));
      const cfg = resolveApiConfig(conn);
      if (cfg.success) {
        cancelChatTurn(cfg.config, 'cuckoo-js:' + st.sessionId).catch(() => { /* 停止信号尽力而为 */ });
      }
    } catch (_) { /* ignore */ }
  }
  if (st.controller) {
    try { st.controller.abort(); } catch (_) { /* ignore */ }
  }
  st.controller = null;
  abortRunningWork(ctx);
  emit(ctx, { type: 'retry-state', state: 'cancelled' });
  emit(ctx, { type: 'ai-state', generating: false });
  emit(ctx, { type: 'task-idle' });
}

/** 把一条用户消息落进当前会话并广播生成中状态；native 与 cuckoo-js 共用。 */
function prepareApiTurn(
  ctx: any,
  state: SessionState,
  opts: ApiRuntimeOptions,
  content: string,
  displayText: string | undefined,
  stored: StoredAttachment[],
): void {
  ensureSystemMessage(state, opts.systemPrompt, opts.systemKey);
  state.compactedThisTurn = false;
  state.trimNoticeShown = false;
  const shown = typeof displayText === 'string' && displayText.trim() ? displayText.trim() : content;
  state.messages.push({
    role: 'user',
    content: content || '（附件）',
    displayText: shown || undefined,
    attachments: stored.length ? stored : undefined,
  });
  // native 模式先留给每轮请求前的自动摘要；这里只做极端条数兜底，避免摘要前丢旧轮。
  if (opts.toolMode === 'cuckoo-js') trimHistoryWithNotice(ctx, state, opts.budget.inputBudget, false);
  else if (state.messages.length > MAX_HISTORY_MESSAGES) trimHistoryWithNotice(ctx, state, 0, false, 'count');
  persist(ctx, state);
  emit(ctx, { type: 'ai-state', generating: true });
  // 模型响应阶段统一三态：还没出字 = 思考中；onText 起由 harness 的 onStream 切到输出中。
  emit(ctx, { type: 'status', text: '模型思考中…', busy: true });
}

/**
 * 发送一条用户消息并流式回传。
 * @returns 与 harness-send IPC 相同的 { success, error, text }
 */
export async function sendApiMessage(ctx: any, text: string, files?: IncomingAttachment[], displayText?: string): Promise<ApiSendResult> {
  const content = typeof text === 'string' ? text.trim() : '';
  const incoming = Array.isArray(files) ? files : [];
  if (!content && incoming.length === 0) return { success: false, error: '消息为空', code: 'empty' };

  const st = getState(ctx);
  // 防并行：先 abort 旧请求并等旧 turn 收尾，再改历史；否则旧 finally 可能把
  // cancelled tool 消息插到新 user 消息后面，形成非法历史。
  const previousTurn = st.turn;
  if (st.controller) {
    try { st.controller.abort(); } catch (_) { /* ignore */ }
    abortRunningWork(ctx);
  }
  if (previousTurn) {
    try { await previousTurn; } catch (_) { /* ignore */ }
  }
  st.controller = new AbortController();
  const controller = st.controller;

  const opts = readOptions(ctx);
  if (!opts.success) {
    st.controller = null;
    emit(ctx, { type: 'notice', text: opts.error });
    emit(ctx, { type: 'status', text: 'API 未配置', busy: false });
    emit(ctx, { type: 'task-idle' });
    return { success: false, error: opts.error, code: 'not_configured' };
  }

  let stored: StoredAttachment[] = [];
  if (incoming.length > 0) {
    const saved = await saveIncomingAttachments(String(ctx.profileId || ''), incoming);
    stored = saved.stored || [];
    if (saved.error) emit(ctx, { type: 'notice', text: saved.error });
    if (!opts.connection.vision) {
      const imgs = stored.filter((a) => a.kind === 'image');
      if (imgs.length > 0) {
        stored = stored.filter((a) => a.kind !== 'image');
        emit(ctx, {
          type: 'notice',
          text: '当前 API 连接未开启“图片输入”，已跳过 ' + imgs.length + ' 张图片；可在 API 设置里开启（网关不支持 vision 时不要开）。',
        });
      }
    }
    if (!content && stored.length === 0) {
      st.controller = null;
      emit(ctx, { type: 'status', text: '就绪', busy: false });
      emit(ctx, { type: 'task-idle' });
      return { success: false, error: saved.error || '附件不可用', code: 'attachments_disabled' };
    }
  }

  // 会话创建时的模式必须和当前连接一致；否则说明用户改了设置但没新建对话。
  // 直接在旧会话上跑另一种协议会污染历史，返回明确错误让 UI 新建对话。
  if (st.toolMode !== opts.toolMode) {
    // 空会话没有历史可污染：允许跟随当前设置，避免首次打开 API 窗口就卡在
    // “旧默认会话是 native / 当前设置是 cuckoo”的假冲突里。
    if (!snapshotHasVisibleHistory(st)) {
      st.toolMode = opts.toolMode;
    } else {
      st.controller = null;
      const error = '工具模式已变化：当前会话是 ' + st.toolMode + '，设置为 ' + opts.toolMode + '。请新建对话后再发送。';
      emit(ctx, { type: 'notice', text: error });
      emit(ctx, { type: 'status', text: '就绪', busy: false });
      emit(ctx, { type: 'task-idle' });
      return { success: false, error, code: 'mode_mismatch' };
    }
  }

  // 切换模型后重新允许图片：旧模型被 400 拒绝不代表新模型不支持视觉
  const visionModel = String(opts.config.model || '');
  if (st.visionUnsupported && st.visionUnsupportedModel && st.visionUnsupportedModel !== visionModel) {
    st.visionUnsupported = false;
    st.visionUnsupportedModel = '';
  }

  // 动态加载：native 模式不把 cuckoo-js/ipc-guard/JS runner 拉进运行时。
  // 先加载再落用户消息，加载失败时不会留下一条没有 assistant 的孤儿用户消息。
  let cuckooModule: typeof import('./cuckoo-js-loop.js') | null = null;
  if (opts.toolMode === 'cuckoo-js') {
    try {
      cuckooModule = await import('./cuckoo-js-loop.js');
    } catch (err: any) {
      st.controller = null;
      const msg = 'cuckoo-js 模块加载失败：' + ((err && err.message) || String(err));
      emit(ctx, { type: 'notice', text: msg });
      emit(ctx, { type: 'status', text: '就绪', busy: false });
      emit(ctx, { type: 'task-idle' });
      return { success: false, error: msg, code: 'request_failed' };
    }
  }

  prepareApiTurn(ctx, st, opts, content, displayText, stored);

  if (cuckooModule) {
    const result = await cuckooModule.runCuckooJsTurn({
      ctx,
      state: st,
      controller,
      runtime: opts,
      hooks: {
        emit,
        persist,
        // cuckoo-js 的内部工具轮也会裁剪历史；走带提示的入口，避免静默丢上下文。
        trimHistory: (state, budget) => trimHistoryWithNotice(ctx, state, budget, false),
        uiDropped,
        // 中间轮已有可见正文 → 提前出标题（长任务不必等整轮脚本跑完）
        earlyTitle: (state) => maybeAutoSessionTitle(ctx, state as SessionState, opts.config, 'early', 'cuckoo-js:' + state.sessionId + ':title'),
      },
    });
    // cuckoo-js 同样需要会话总结标题（整轮收尾兜底；early 已在中间轮触发过）。
    // 标题请求走按会话固定的专用 conversation id，避免每次请求都在网关新建网页会话。
    if (result && result.success && result.text) {
      maybeAutoSessionTitle(ctx, st, opts.config, 'final', 'cuckoo-js:' + st.sessionId + ':title');
    }
    return result;
  }

  const { config, toolsEnabled, maxToolRounds, budget, tools } = opts;
  let finishTurn: () => void = () => { /* set below */ };
  const turn = new Promise<void>((resolve) => { finishTurn = resolve; });
  st.turn = turn;
  let lastText = '';
  // 本轮工具调用如果被停止/异常打断，finally 里补齐缺失的 tool 消息，
  // 绝不把 assistant(tool_calls=[...]) 单独留在历史里（下一轮网关会 400）。
  let pendingAssistant: ApiChatMessage | null = null;
  let pendingCalls: ApiToolCall[] = [];
  const completedToolIds = new Set<string>();
  try {
    for (let round = 0; round < maxToolRounds; round++) {
      if (controller.signal.aborted) return { success: false, error: '已停止', code: 'stopped' };
      pendingAssistant = null;
      pendingCalls = [];
      completedToolIds.clear();
      // 每轮工具循环开始 = 模型基于（上轮工具结果）继续思考；出字后由 harness 的 onStream 接管为输出中。
      emit(ctx, { type: 'status', text: '模型思考中…', busy: true });

      const compacted = await maybeCompactContext(ctx, st, opts, controller.signal);
      if (controller.signal.aborted) return { success: false, error: '已停止', code: 'stopped' };
      trimHistoryWithNotice(ctx, st, budget.inputBudget, compacted || !!st.compactedThisTurn);
      const requestMessages = mergeSummaryIntoSystem(await materializeMessages(
        st.messages,
        opts.connection.vision && !st.visionUnsupported ? 8 : 0,
      ));
      const requestOptions = {
        config,
        tools,
        signal: controller.signal,
        reasoningEffort: opts.connection.reasoningEffort,
        maxOutputTokens: budget.outputReserve,
        usageReporting: opts.connection.usageReporting,
        onRetry: (retry: any) => {
          emit(ctx, {
            type: 'retry-state',
            state: retry && retry.state,
            delayMs: retry && retry.delayMs,
            is429: !!(retry && retry.is429),
            count: retry && retry.count,
          });
        },
        onText: (textSoFar: string, thinkSoFar: string) => {
          if (uiDropped(st)) return;
          emit(ctx, { type: 'stream', think: thinkSoFar, text: textSoFar, finished: false });
          // 流式过程中按已生成字符估算速度，节流 600ms；最终以 usage.completion_tokens 为准。
          const now = Date.now();
          if (now - lastTpsAt >= 600) {
            lastTpsAt = now;
            const est = estimateTokens(textSoFar) + estimateTokens(thinkSoFar);
            const sec = Math.max(0.2, (now - roundStartedAt) / 1000);
            const liveTps = Math.round((est / sec) * 10) / 10;
            if (liveTps > 0) emit(ctx, { type: 'tps', tps: liveTps });
          }
        },
      };
      const roundStartedAt = Date.now();
      let lastTpsAt = 0;
      let result;
      try {
        result = await streamChat({ ...requestOptions, messages: requestMessages });
      } catch (err: any) {
        // 有的网关/上游会把 image_url 内容块序列化成 type=unknown 并 400。
        // 图片是尽力而为的增强，不能因此让整轮对话失败：自动降级纯文本重试一次。
        const hasImage = requestMessages.some((m) => Array.isArray(m.content)
          && m.content.some((p: any) => p && p.type === 'image_url'));
        if (Number(err && err.status) !== 400 || !hasImage) throw err;
        if (controller.signal.aborted || uiDropped(st)) return { success: false, error: '已停止', code: 'stopped' };
        // 400 不一定是“不支持图片”：可能是上下文超限/参数错误。只有错误详情确实
        // 指向 image/vision/content 时才永久禁用当前模型的图片，避免误伤其他模型。
        const errDetail = String((err && err.message) || '') + ' ' + String((err && (err as any).body) || '');
        const imageRelated = /image|vision|multimodal|image_url|unknown|content/i.test(errDetail);
        if (imageRelated) {
          st.visionUnsupported = true;
          st.visionUnsupportedModel = visionModel;
        }
        emit(ctx, {
          type: 'notice',
          text: imageRelated
            ? '上游网关不支持图片内容块（400），已自动去掉图片、改为纯文本重试；本次图片没有进入模型上下文。'
            : '上游拒绝带图片的请求（400），已自动去掉图片重试；未禁用后续图片输入。',
        });
        const textOnly = mergeSummaryIntoSystem(await materializeMessages(st.messages, 0, {
          zeroImagePlaceholder: '[图片未发送：上游网关拒绝图片输入（400），本轮对话没有图片内容，不能描述或猜测图片内容]',
        }));
        result = await streamChat({ ...requestOptions, messages: textOnly });
      }
      if (controller.signal.aborted || uiDropped(st)) return { success: false, error: '已停止', code: 'stopped' };
      const elapsedSec = Math.max(0.2, (Date.now() - roundStartedAt) / 1000);
      const promptTokens = Number(result.usage && result.usage.prompt_tokens) || 0;
      const completionTokens = Number(result.usage && result.usage.completion_tokens) || 0;
      const tps = completionTokens > 0
        ? Math.round((completionTokens / elapsedSec) * 10) / 10
        : Math.round(((result.text || '').length / 3.5 / elapsedSec) * 10) / 10;
      const contextTokens = (promptTokens + completionTokens) > 0
        ? promptTokens + completionTokens
        : st.messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
      if (result.usage) {
        for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
          st.usageTotal[key] = (Number(st.usageTotal[key]) || 0) + (Number(result.usage[key]) || 0);
        }
      }
      emit(ctx, {
        type: 'usage',
        usage: result.usage || {},
        total: { ...st.usageTotal },
        context: contextTokens,
        contextLimit: budget.inputBudget,
        tps: tps > 0 ? tps : 0,
      });

      if (controller.signal.aborted) return { success: false, error: '已停止', code: 'stopped' };

      lastText = result.text || '';
      const calls: ApiToolCall[] = Array.isArray(result.toolCalls) ? result.toolCalls : [];
      // 上游按 max_tokens 截断时 finish_reason=length；不提示的话界面看起来就是
      // “自己停了”，用户无法判断是模型结束还是额度用尽。
      if (result.finishReason === 'length') {
        emit(ctx, {
          type: 'notice',
          text: '输出达到上限（' + budget.outputReserve + ' tokens），本轮回复被截断。可在“API 设置”里调高最大输出，或把任务拆小。',
        });
      }
      if (calls.length === 0) {
        if (lastText) {
          st.messages.push({ role: 'assistant', content: lastText });
          persist(ctx, st);
        }
        emit(ctx, { type: 'stream', think: result.think || '', text: lastText, finished: true });
        emit(ctx, { type: 'assistant-done', text: lastText, hasTool: false });
        emit(ctx, { type: 'status', text: '就绪', busy: false });
        emit(ctx, { type: 'task-idle' });
        // 首轮完成后异步补一个模型总结标题（不阻塞收尾，失败静默）
        if (lastText) maybeAutoSessionTitle(ctx, st, config, 'final');
        return { success: true, text: lastText };
      }

      if (!toolsEnabled) {
        const msg = '模型返回了工具调用，但当前 API 连接的工具调用开关是关闭的。可在“API 设置”里打开。';
        emit(ctx, { type: 'notice', text: msg });
        emit(ctx, { type: 'assistant-done', text: lastText || msg, hasTool: false });
        emit(ctx, { type: 'status', text: 'API 工具调用已关闭', busy: false });
        emit(ctx, { type: 'task-idle' });
        return { success: false, error: msg, code: 'tools_disabled' };
      }

      // 中间轮若有文字，先作为一条 assistant 消息展示并入库；工具卡随后出现。
      if (lastText) {
        emit(ctx, { type: 'assistant', text: lastText, hasTool: true });
      }
      const assistant: ApiChatMessage = {
        role: 'assistant',
        content: lastText || null,
        tool_calls: calls,
      };
      pendingAssistant = assistant;
      pendingCalls = calls;
      completedToolIds.clear();
      st.messages.push(assistant);
      persist(ctx, st);
      // 长任务提前出标题：首个有正文的 assistant 已落库，不必等整轮工具跑完。
      // 只有仍为默认标题、且从未触发过时才真正发请求（见 maybeAutoSessionTitle 的 early 闸门）。
      if (lastText) maybeAutoSessionTitle(ctx, st, config, 'early');

      for (const call of calls) {
        if (controller.signal.aborted || uiDropped(st)) return { success: false, error: '已停止', code: 'stopped' };
        const code = formatToolCall(call);
        emit(ctx, { type: 'tool-start', code });
        // nameConversation 必须写 API 会话库；走注册表会落到网页 sessionStore（两份数据）
        const exec = call.function && call.function.name === 'nameConversation'
          ? applyConversationTitle(ctx, st, call)
          : await executeApiToolCall(ctx, call, controller.signal);
        // 工具执行期间用户点了新对话/关窗：结果已经产生，但不能再画到新会话里，
        // 也不能 push 进已清空的 messages（否则出现没有 assistant 的孤儿 tool）
        if (controller.signal.aborted || uiDropped(st)) return { success: false, error: '已停止', code: 'stopped' };
        emit(ctx, {
          type: 'tool-end',
          success: exec.success,
          output: exec.output,
          error: exec.error || '',
          code,
        });
        st.messages.push({ role: 'tool', tool_call_id: call.id, content: exec.output || 'ok' });
        completedToolIds.add(call.id);
        persist(ctx, st);
      }
      pendingAssistant = null;
      pendingCalls = [];
    }

    const msg = '工具调用超过最大轮数（' + maxToolRounds + '），已停止。可在“API 设置”里调大轮数（上限 500），或把任务拆小。';
    if (uiDropped(st)) return { success: false, error: '已停止', code: 'stopped' };
    emit(ctx, { type: 'notice', text: msg });
    emit(ctx, { type: 'assistant-done', text: lastText || msg, hasTool: false });
    emit(ctx, { type: 'status', text: '工具轮数超限', busy: false });
    emit(ctx, { type: 'task-idle' });
    return { success: false, error: msg, code: 'rounds_limit' };
  } catch (err: any) {
    if (controller.signal.aborted || uiDropped(st)) return { success: false, error: '已停止', code: 'stopped' };
    const msg = formatError(err);
    emit(ctx, { type: 'notice', text: msg });
    emit(ctx, { type: 'status', text: 'API 请求失败', busy: false });
    emit(ctx, { type: 'task-idle' });
    return { success: false, error: msg, code: 'request_failed' };
  } finally {
    if (!st.disposed) {
      if (st.pendingReset) {
        st.messages = [];
        st.pendingReset = false;
      } else {
        fillMissingToolResults(st.messages, pendingAssistant, pendingCalls, completedToolIds);
      }
      persist(ctx, st);
    }
    if (st.turn === turn) st.turn = null;
    finishTurn();
    if (st.controller === controller) st.controller = null;
    emit(ctx, { type: 'ai-state', generating: false });
  }
}
