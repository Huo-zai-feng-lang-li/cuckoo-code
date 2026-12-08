/**
 * API 模式自动上下文摘要。
 *
 * 只在接近预算时触发：把较早的完整轮次交给当前模型压缩成结构化摘要，
 * 最近轮次保留原文。摘要失败由 runtime 回退到原裁剪逻辑。
 */
import type { ApiChatMessage, ApiContentPart } from './client.js';
import { estimateMessagesTokens, estimateTokens, splitTurns } from './context.js';

export const COMPACTION_THRESHOLD = 0.85;
export const COMPACTION_TARGET = 0.65;
export const COMPACTION_KEEP_TURNS = 6;
/** 摘要请求的输出 max_tokens 上限（仅作请求参数，不代表摘要文本的实际大小）。 */
export const SUMMARY_OUTPUT_TOKENS = 16000;
/**
 * 估算“摘要后体积”时使用的摘要预期 token 数。
 * 必须用实际预期规模，不能用 SUMMARY_OUTPUT_TOKENS：后者是输出上限（16K），
 * 当作固定占用会让 projected 恒大于原文，导致小历史永不触发摘要、
 * 大历史被过度前移吞掉最近轮次。
 */
const SUMMARY_EXPECTED_TOKENS = 2500;
export const SUMMARY_PREFIX = '【较早对话的压缩摘要】';
export const EXTRACTIVE_PREFIX = '【本地抽取摘要】';

const MIN_RECENT_RATIO = 0.2;
const SUMMARY_PROMPT_OVERHEAD = 20000;

export interface CompactionOptions {
  inputBudget: number;
  threshold?: number;
  target?: number;
  keepRecentTurns?: number;
}

export interface CompactionPlan {
  /** 等待摘要的旧轮次（不含摘要 system） */
  oldMessages: ApiChatMessage[];
  /** 原文保留的最近轮次 */
  recentMessages: ApiChatMessage[];
  /** 已有摘要正文；没有则为空串 */
  previousSummary: string;
  totalTokens: number;
  oldTokens: number;
  recentTokens: number;
  oldTurns: number;
  recentTurns: number;
}

/** 是否为自动摘要生成的 system 消息。 */
export function isSummaryMessage(message: ApiChatMessage | null | undefined): boolean {
  return !!message && message.role === 'system' && message.compaction === 'summary';
}

/** 拆出所有前导 system 与正文；摘要消息也在 systems 里。 */
export function splitLeadingSystems(messages: ApiChatMessage[]): {
  systems: ApiChatMessage[];
  body: ApiChatMessage[];
} {
  const systems: ApiChatMessage[] = [];
  let start = 0;
  while (start < messages.length && messages[start] && messages[start].role === 'system') {
    systems.push(messages[start]);
    start++;
  }
  return { systems, body: messages.slice(start) };
}

function contentText(content: ApiChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p): p is Extract<ApiContentPart, { type: 'text' }> => !!p && p.type === 'text')
    .map((p) => p.text)
    .join('');
}

function summaryTextOf(messages: ApiChatMessage[]): string {
  const found = messages.find(isSummaryMessage);
  if (!found) return '';
  return contentText(found.content).replace(SUMMARY_PREFIX, '').trim();
}

function tokensOf(messages: ApiChatMessage[]): number {
  return estimateMessagesTokens(messages);
}

/**
 * 规划一次压缩；不满足阈值、没有旧轮或摘要收益不足时返回 null。
 * 至少保留最近 6 轮，并把最近原文抬到预算的 20%，避免摘要后立刻又缺上下文。
 */
export function planCompaction(messages: ApiChatMessage[], opts: CompactionOptions): CompactionPlan | null {
  const budget = Math.max(1024, Math.round(Number(opts.inputBudget) || 0));
  const totalTokens = tokensOf(messages);
  const threshold = budget * (opts.threshold ?? COMPACTION_THRESHOLD);
  if (totalTokens < threshold) return null;

  const { systems, body } = splitLeadingSystems(messages);
  const previousSummary = summaryTextOf(systems);
  const turns = splitTurns(body);
  if (turns.length < 2) return null;

  const keepTurns = Math.max(1, Math.floor(opts.keepRecentTurns ?? COMPACTION_KEEP_TURNS));
  // 最近 keepTurns 轮必须保留原文；总轮数不够时没有“旧轮”可摘要，直接交给裁剪。
  // 旧实现用 Math.max(1, ...) 强行留 1 条旧轮，会把最近 6 轮吃到 5 轮；
  // 压缩后仍超阈值时下一轮会继续压，逐轮吞掉最近轮。
  if (turns.length <= keepTurns) return null;
  let recentStart = Math.max(1, turns.length - keepTurns);
  let recentTokens = tokensOf(([] as ApiChatMessage[]).concat(...turns.slice(recentStart)));
  const minRecentTokens = budget * MIN_RECENT_RATIO;
  while (recentStart > 0 && recentTokens < minRecentTokens) {
    recentStart--;
    recentTokens += tokensOf(turns[recentStart]);
  }

  const old = turns.slice(0, recentStart);
  if (!old.length) return null;
  let oldTokens = tokensOf(([] as ApiChatMessage[]).concat(...old));
  let projected = totalTokens - oldTokens + SUMMARY_EXPECTED_TOKENS;
  const target = budget * (opts.target ?? COMPACTION_TARGET);
  // 摘要后仍高于目标时，把更早的“最近轮”也纳入摘要；但必须守住 keepTurns 下限
  // （需求：最近至少 6 轮原文），且始终保留最后一轮原文。
  while (projected > target && recentStart < turns.length - keepTurns) {
    const moved = turns[recentStart];
    old.push(moved);
    oldTokens += tokensOf(moved);
    recentTokens -= tokensOf(moved);
    recentStart++;
    projected = totalTokens - oldTokens + SUMMARY_EXPECTED_TOKENS;
  }
  if (projected >= totalTokens * 0.95) return null;

  const recent = turns.slice(recentStart);
  return {
    oldMessages: ([] as ApiChatMessage[]).concat(...old),
    recentMessages: ([] as ApiChatMessage[]).concat(...recent),
    previousSummary,
    totalTokens,
    oldTokens,
    recentTokens,
    oldTurns: old.length,
    recentTurns: recent.length,
  };
}

function clipText(text: string, maxChars: number): string {
  const clean = String(text || '').trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, maxChars) + '\n…[已截断]';
}

function toolNames(messages: ApiChatMessage[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const call of m.tool_calls) {
      if (call && call.id && call.function && call.function.name) names.set(call.id, call.function.name);
    }
  }
  return names;
}

function renderOne(message: ApiChatMessage, maxChars: number, names: Map<string, string>): string {
  if (message.role === 'system') return '';
  if (message.role === 'tool') {
    const name = names.get(String(message.tool_call_id || '')) || '工具';
    return '【工具结果 ' + name + '】\n' + clipText(contentText(message.content), Math.floor(maxChars / 2));
  }
  if (message.role === 'user') {
    const attach = Array.isArray(message.attachments) && message.attachments.length
      ? '\n[附件] ' + message.attachments.map((a) => a && a.name).filter(Boolean).join('、')
      : '';
    return '【用户】\n' + clipText(contentText(message.content), maxChars) + attach;
  }
  const calls = Array.isArray(message.tool_calls) && message.tool_calls.length
    ? '\n【调用工具】' + message.tool_calls.map((c) => {
      const name = c && c.function ? c.function.name : '工具';
      return name + '(' + clipText(c && c.function ? c.function.arguments : '', Math.floor(maxChars / 2)) + ')';
    }).join('；')
    : '';
  return '【助手】\n' + clipText(contentText(message.content), maxChars) + calls;
}

/**
 * 把旧轮次渲染成摘要输入。逐级压缩单条工具输出；仍放不下时从最旧开始省略，
 * 并在开头标注省略数量，绝不把 transcript 直接撑爆摘要请求。
 */
export function renderTranscript(messages: ApiChatMessage[], maxTokens: number): string {
  const names = toolNames(messages);
  for (const maxChars of [12000, 6000, 3000, 1500]) {
    const text = messages.map((m) => renderOne(m, maxChars, names)).filter(Boolean).join('\n\n');
    if (estimateTokens(text) <= maxTokens) return text;
  }
  const picked: string[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = renderOne(messages[i], 1500, names);
    if (!text) continue;
    const cost = estimateTokens(text);
    if (used + cost > Math.max(512, maxTokens - 200)) break;
    picked.unshift(text);
    used += cost;
  }
  const omitted = Math.max(0, messages.length - picked.length);
  return (omitted ? '（更早的 ' + omitted + ' 条记录因摘要输入上限省略）\n\n' : '') + picked.join('\n\n');
}

const SUMMARY_SYSTEM_PROMPT = [
  '你是上下文压缩器。把用户提供的“较早对话”压缩成一份供后续继续工作的摘要。',
  '硬性要求：',
  '1. 只输出摘要正文，不要寒暄、不要复述本指令、不要调用工具。',
  '2. 必须保留：用户目标与约束、已确认决策、文件路径、关键代码改动、命令与关键结果、报错与修复、未完成事项、下一步。',
  '3. 精确保留标识符、数字、路径、URL、版本号；不确定的内容标注“不确定”，禁止编造。',
  '4. 工具输出只保留结论和关键证据，不要逐行抄写。',
  '5. 用中文，按“目标 / 已完成 / 关键文件与改动 / 关键命令与结果 / 未决问题 / 下一步”分节；没有的节省略。',
  '6. 尽量控制在 3000 字以内。已有摘要里仍然有效的信息必须合并保留，不要丢掉。',
].join('\n');

/** 构造摘要请求；tools 为空，避免摘要模型去执行工具。 */
export function buildSummaryMessages(plan: CompactionPlan, contextWindow: number): ApiChatMessage[] {
  const windowTokens = Math.max(8192, Math.round(Number(contextWindow) || 131072));
  const transcriptBudget = Math.max(4000, windowTokens - SUMMARY_PROMPT_OVERHEAD);
  const transcript = renderTranscript(plan.oldMessages, transcriptBudget);
  const previous = plan.previousSummary
    ? '【已有摘要】\n' + plan.previousSummary
    : '【已有摘要】\n（无）';
  return [
    { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
    {
      role: 'user',
      content: previous
        + '\n\n【较早对话原文】\n' + (transcript || '（无可摘要内容）')
        + '\n\n请输出合并后的摘要正文。',
    },
  ];
}

function appendText(content: ApiChatMessage['content'], text: string): ApiChatMessage['content'] {
  if (typeof content === 'string') return content + '\n\n' + text;
  if (Array.isArray(content)) return [...content, { type: 'text', text: '\n\n' + text }];
  return text;
}

function uniqueStrings(values: string[], limit: number): string[] {
  const out: string[] = [];
  for (const raw of values) {
    const value = String(raw || '').trim();
    if (!value || out.includes(value)) continue;
    out.push(value);
    if (out.length >= limit) break;
  }
  return out;
}

function messagePlainText(message: ApiChatMessage, names: Map<string, string>): string {
  const base = contentText(message.content);
  if (message.role === 'tool') {
    const name = names.get(String(message.tool_call_id || '')) || '工具';
    return '【工具 ' + name + '】' + base;
  }
  if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
    return base + '\n' + message.tool_calls.map((c) => {
      const name = c && c.function ? c.function.name : '工具';
      const args = c && c.function ? clipText(c.function.arguments, 200) : '';
      return '【调用】' + name + (args ? '(' + args + ')' : '');
    }).join('\n');
  }
  return base;
}

/**
 * 模型摘要失败时的兜底：不再只裁剪，而是从旧轮次里抽取路径、命令、用户目标和助手结论。
 * 质量不如模型摘要，但比直接丢最旧轮次保留更多可执行信息，且不会发第二次模型请求。
 */
export function buildExtractiveSummary(plan: CompactionPlan, maxChars = 12000): string {
  const names = toolNames(plan.oldMessages);
  const scan = plan.oldMessages.map((m) => messagePlainText(m, names)).join('\n').slice(0, 160000);
  const paths = uniqueStrings([
    ...(scan.match(/[A-Za-z]:\\[^\s"'<>|，。；）]+/g) || []),
    ...(scan.match(/\/(?:Users|home|var|etc|opt|tmp|workspace)\/[^\s"'<>|，。；）]+/g) || []),
  ], 24);
  const commands = uniqueStrings(
    (scan.match(/(?:^|\s)(?:npm|npx|pnpm|yarn|git|python|node|pwsh|powershell|go|cargo|flutter|dotnet|java|docker|kubectl)\b[^\n]{0,140}/g) || [])
      .map((line) => line.trim()),
    16,
  );
  const users = plan.oldMessages
    .filter((m) => m.role === 'user' && !(m as any).internal)
    .slice(-10)
    .map((m) => clipText(contentText(m.content), 180));
  const assistants = plan.oldMessages
    .filter((m) => m.role === 'assistant' && contentText(m.content).trim())
    .slice(-8)
    .map((m) => clipText(contentText(m.content), 180));
  const tools = plan.oldMessages
    .filter((m) => m.role === 'tool')
    .slice(-6)
    .map((m) => {
      const name = names.get(String(m.tool_call_id || '')) || '工具';
      return '【' + name + '】' + clipText(contentText(m.content), 120);
    });

  const header = EXTRACTIVE_PREFIX + ' 模型摘要不可用，以下是旧对话的本地抽取，可能不完整。'
    + '\n旧对话：' + plan.oldTurns + ' 轮，约 ' + plan.oldTokens + ' tokens。';
  const sections: string[] = [];
  if (paths.length) sections.push('【关键路径】\n' + paths.map((v) => '- ' + v).join('\n'));
  if (commands.length) sections.push('【关键命令】\n' + commands.map((v) => '- ' + v).join('\n'));
  if (users.length) sections.push('【用户目标/问题摘录】\n' + users.map((v) => '- ' + v).join('\n'));
  if (assistants.length) sections.push('【助手结论摘录】\n' + assistants.map((v) => '- ' + v).join('\n'));
  if (tools.length) sections.push('【最近工具结果】\n' + tools.map((v) => '- ' + v).join('\n'));
  if (!sections.length) return clipText(header + '\n（没有可抽取的文本）', Math.max(200, maxChars));
  return clipText(header + '\n\n' + sections.join('\n\n'), Math.max(200, maxChars));
}

/**
 * 请求前把摘要 system 合并进首条 system。部分上游只接受一条 system；
 * 合并后仍保持“系统提示在前、最近对话在后”的合法结构。
 */
export function mergeSummaryIntoSystem(messages: ApiChatMessage[]): ApiChatMessage[] {
  const summary = messages.find(isSummaryMessage);
  if (!summary) return messages;
  const base = messages.find((m) => m.role === 'system' && !isSummaryMessage(m));
  const rest = messages.filter((m) => m !== summary && m !== base);
  const text = contentText(summary.content).trim();
  if (!base) return [{ role: 'system', content: text }, ...rest];
  return [{ ...base, content: appendText(base.content, text) }, ...rest];
}
