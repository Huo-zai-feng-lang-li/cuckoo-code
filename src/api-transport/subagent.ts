/**
 * API 窗口的 headless 子代理。
 *
 * 与网页子代理的区别：
 * - 不创建隐藏窗口、不加载网页、不注入 bridge；
 * - 直接用父窗口的 API 连接配置发 OpenAI 兼容请求；
 * - 独立 messages，不污染父对话；
 * - 工具执行复用 executeApiToolCall 的 guard，不绕过权限闸。
 *
 * 这里只负责一次子代理作业；并发信号量、进度表、取消由 app/subagent.ts 统一管。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readPrefs, getApiConnection } from '../app/ui-prefs.js';
import { resolveApiConfig } from './config.js';
import { streamChat } from './client.js';
import type { ApiChatMessage, StreamChatResult } from './client.js';
import { buildOpenAiTools, executeApiToolCall } from './tool-loop.js';
import { buildApiSystemPrompt } from './system-prompt.js';
import { estimateJsonTokens, resolveContextBudget, trimMessagesToBudget } from './context.js';
import { normalizeWriteScope, isReadOnlyToolList } from '../infra/agent-scope.js';

const execFileAsync = promisify(execFile);

/** 子代理绝不暴露这些工具：递归、父窗口副作用、父计划/记忆污染 */
export const SUBAGENT_EXCLUDED_TOOLS = new Set([
  'runAgent',
  'runAgents',
  'attachFile',
  'todoWrite',
  'goalDone',
  'nameConversation',
  'remember',
  'forgetMemory',
  'createSnapshot',
  'listSnapshots',
  'restoreSnapshot',
  'openBrowserWindow',
  'injectJS',
]);

const MAX_RESULT_CHARS = 12_000;
const MAX_INLINE_DIFF_CHARS = 8_000;
/** 父代理未配置时的兜底轮数（与 ui-prefs DEFAULTS.apiTransport.maxToolRounds 一致）。 */
const FALLBACK_MAX_ROUNDS = 150;
/** 轮数钳制上限（与主代理 maxToolRounds 的 1~500 保持一致）。 */
const MAX_ROUNDS_LIMIT = 500;

export interface ApiSubagentAgent {
  name: string;
  systemPrompt?: string;
  /** frontmatter 声明；undefined 表示不限制（仍受 SUBAGENT_EXCLUDED_TOOLS 限制） */
  tools?: string[];
  maxTurns?: number;
}

export interface ApiSubagentRequest {
  ctx: any;
  agent: ApiSubagentAgent;
  task: string;
  /** 父代理声明的写作用域（文件或 dir/**） */
  files?: string[];
  /** 伪 windowId，仅用于日志与临时文件名 */
  jobId: number;
  signal: AbortSignal;
  onProgress?: (patch: { turn?: number; preview?: string; status?: string }) => void;
}

export interface ApiSubagentDeps {
  streamChatImpl?: typeof streamChat;
  executeToolImpl?: typeof executeApiToolCall;
  buildToolsImpl?: typeof buildOpenAiTools;
  readConnectionImpl?: (profileId: string) => { connection: any; error?: string };
  buildSystemPromptImpl?: (opts: { selectedDir: string; customSystemPrompt?: string }) => string;
  buildEvidenceImpl?: (opts: { projectDir: string; jobId: number; readOnly: boolean }) => Promise<string>;
}

export interface ApiSubagentResult {
  text: string;
  /** 轮次用尽时为 true，父代理应知道结果不完整 */
  partial: boolean;
}

function isReadOnlyAgent(tools?: string[]): boolean {
  return isReadOnlyToolList(tools);
}

function capText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit) + '\n…（已截断 ' + (text.length - limit) + ' 字符）';
}

async function writeTemp(name: string, content: string): Promise<string> {
  const dir = path.join(os.tmpdir(), 'cuckoo-subagent');
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await fs.promises.writeFile(file, content, 'utf-8');
  return file;
}

/** 子代理最终结果超长时落盘，父代理只拿摘要 + 路径，避免撑爆父上下文 */
async function capResultText(text: string, jobId: number): Promise<string> {
  if (text.length <= MAX_RESULT_CHARS) return text;
  const file = await writeTemp('result-' + jobId + '.txt', text);
  return text.slice(0, MAX_RESULT_CHARS)
    + '\n…（结果过长，已落盘 ' + text.length + ' 字符：' + file + '；需要细节时 read 该文件）';
}

/**
 * 子代理中断轨迹。
 *
 * 背景：子代理跑 10 分钟超时后，父代理原本只拿到一行「子代理执行超时」，
 * 不知道它读了哪些文件、执行了什么命令、走到第几轮——等于白等。
 * 这里记录每轮工具调用与输出，超时/取消时落盘并在错误信息里附路径，供父代理续做。
 */
interface SubagentTrace {
  agentName: string;
  round: number;
  entries: string[];
  lastText: string;
}

async function dumpTrace(trace: SubagentTrace, jobId: number): Promise<string | null> {
  try {
    const body = [
      '# 子代理中断轨迹（job ' + jobId + '，代理 ' + trace.agentName + '）',
      '',
      '> 子代理未正常结束。下面是中断前已执行的最完整记录。',
      '> 磁盘上的文件改动是真实的，请用 git status / git diff 核对后再继续。',
      '',
      '## 执行到第 ' + (trace.round + 1) + ' 轮',
      '',
      trace.entries.length > 0 ? trace.entries.join('\n\n') : '（尚未执行任何工具调用）',
      '',
      '## 最后的模型文本',
      '',
      trace.lastText ? capText(trace.lastText, 4_000) : '（无）',
      '',
    ].join('\n');
    return await writeTemp('trace-' + jobId + '.md', body);
  } catch (_) {
    return null;
  }
}

async function git(projectDir: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: projectDir,
      timeout: 8_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return String(stdout || '');
  } catch (_) {
    return null;
  }
}

/**
 * 采集父代理真实改动。审计只认磁盘与 git，不认父代理自述。
 */
async function buildChangeEvidence(opts: { projectDir: string; jobId: number; readOnly: boolean }): Promise<string> {
  const inside = await git(opts.projectDir, ['rev-parse', '--is-inside-work-tree']);
  if (!inside || inside.trim() !== 'true') {
    return [
      '## 父代理改动证据',
      '（当前目录不是 git 仓库，无法自动采集 diff；只能 read 实际文件核对当前内容，不要假设父代理改过什么。）',
    ].join('\n');
  }

  const status = (await git(opts.projectDir, ['status', '--porcelain'])) || '';
  // HEAD 包含已暂存 + 未暂存；空仓库没有 HEAD，回退到工作区 diff
  const stat = (await git(opts.projectDir, ['diff', 'HEAD', '--stat']))
    ?? (await git(opts.projectDir, ['diff', '--stat']))
    ?? '';
  const statusText = status.length > 6_000 ? status.slice(0, 6_000) + '\n…（status 过长已截断）' : status;
  const statText = stat.length > 4_000 ? stat.slice(0, 4_000) + '\n…（stat 过长已截断）' : stat;
  const lines = [
    '## 父代理改动证据（git）',
    '### status --porcelain',
    '```',
    statusText.trim() || '(工作区干净)',
    '```',
    '### diff --stat',
    '```',
    statText.trim() || '(已跟踪文件无差异)',
    '```',
    '未跟踪文件只出现在 status 里，需要逐行核对时直接 read。',
  ];

  if (opts.readOnly) {
    const diff = (await git(opts.projectDir, ['diff', 'HEAD', '--unified=3']))
      ?? (await git(opts.projectDir, ['diff', '--unified=3']))
      ?? '';
    if (!diff.trim()) {
      lines.push('### diff', '```', '(已跟踪文件无差异)', '```');
    } else if (diff.length > MAX_INLINE_DIFF_CHARS) {
      const file = await writeTemp('diff-' + opts.jobId + '.diff', diff);
      lines.push(
        '### diff',
        '完整 diff 太长（' + diff.length + ' 字符），已落盘：' + file,
        '先用 read / readLines 读这个文件，再下结论；下面是前 ' + MAX_INLINE_DIFF_CHARS + ' 字符：',
        '```diff',
        diff.slice(0, MAX_INLINE_DIFF_CHARS),
        '```'
      );
    } else {
      lines.push('### diff', '```diff', diff, '```');
    }
  } else {
    lines.push('（写代理不注入完整 diff，避免把父代理改动当成可继续扩写的授权；需要核对时 read 文件。）');
  }

  return lines.join('\n');
}

function buildSystemPrompt(opts: {
  ctx: any;
  agent: ApiSubagentAgent;
  projectDir: string;
  connection: any;
  allowedToolNames: string[];
  build: (opts: { selectedDir: string; customSystemPrompt?: string }) => string;
}): string {
  const base = opts.build({
    selectedDir: opts.projectDir,
    customSystemPrompt: opts.connection.systemPrompt || '',
  });
  const role = [
    '---',
    '## 子代理身份',
    '你是子代理「' + opts.agent.name + '」，由父代理派发，只负责下面这一件事。',
    '你没有父对话历史；不要猜测父代理做过什么，文件与 git diff 是唯一事实来源。',
    '不要扩大任务范围；不要调用 runAgent / runAgents 再派子代理（工具集里也没有）。',
    opts.allowedToolNames.length > 0
      ? '本次允许的工具：' + opts.allowedToolNames.join(', ') + '。'
      : '',
    '完成后给父代理一份可核验的结果：改了哪些文件、关键行为、验证命令与结果、未完成项。',
  ].filter(Boolean).join('\n');
  const extra = typeof opts.agent.systemPrompt === 'string' && opts.agent.systemPrompt.trim()
    ? '\n\n## 角色指令\n' + opts.agent.systemPrompt.trim()
    : '';
  return base + '\n\n' + role + extra;
}

function buildTaskMessage(task: string, files: string[] | undefined, evidence: string, readOnly: boolean): string {
  const scope = files && files.length > 0
    ? '## 允许修改的范围\n' + files.map((f) => '- ' + f).join('\n')
      + '\n只允许改这些路径；越界会被工具直接拒绝。写文件必须用 edit / write / deleteFile（受作用域保护）；bash / pwsh 只用于只读命令或测试，不要用重定向或脚本绕过作用域写目标文件。\n\n'
    : '';
  const audit = readOnly
    ? '## 审计要求\n这是只读任务：不要修改任何文件。逐条指出真实差异、影响与风险；引用具体文件与行，不要泛泛而谈。\n\n'
    : '';
  return [
    '## 任务',
    task.trim(),
    '',
    scope + audit + evidence,
    '',
    '## 执行要求',
    '- 先核对证据与相关文件，再动手；不要凭印象。',
    '- 改完必须验证（测试 / typecheck / 实际读回），验证失败要说清楚。',
    '- 最终答复只给结论、证据、未完成项，不要复述整段代码。',
  ].join('\n');
}

/**
 * 执行一次 API 子代理作业。
 * @throws 配置错误、超时、取消、API 错误；错误文本可直接作为父代理的 tool 结果
 */
export async function runApiSubagent(
  req: ApiSubagentRequest,
  deps: ApiSubagentDeps = {},
): Promise<ApiSubagentResult> {
  const ctx = req.ctx;
  const store = ctx && ctx.sessionStore;
  const projectDir = String((store && store.state && store.state.selectedProjectDir) || '').trim();
  if (!projectDir) throw new Error('API 子代理失败：当前窗口没有选择项目目录');

  const profileId = String(ctx.profileId || 'default');
  const readConnection = deps.readConnectionImpl || ((id: string) => {
    const prefs = readPrefs();
    const connection = getApiConnection(prefs, id);
    const cfg = resolveApiConfig(connection);
    return cfg.success ? { connection } : { connection, error: cfg.error };
  });
  const resolved = readConnection(profileId);
  if (resolved.error) throw new Error('API 子代理失败：' + resolved.error);
  const connection = resolved.connection || {};
  if (!connection.toolsEnabled) throw new Error('API 子代理失败：当前 API 连接关闭了工具调用（toolsEnabled=false）');
  if (connection.toolMode === 'cuckoo-js') {
    throw new Error('API 子代理只支持 native 工具模式；请先在 API 设置里切换工具模式');
  }

  const cfg = resolveApiConfig(connection);
  if (!cfg.success) throw new Error('API 子代理失败：' + cfg.error);

  const buildTools = deps.buildToolsImpl || buildOpenAiTools;
  const allTools = buildTools(SUBAGENT_EXCLUDED_TOOLS);
  const declared = Array.isArray(req.agent.tools) && req.agent.tools.length > 0
    ? new Set(req.agent.tools)
    : null;
  const tools = declared
    ? allTools.filter((t) => declared.has(t.function.name))
    : allTools;
  const allowedToolNames = tools.map((t) => t.function.name);
  if (tools.length === 0) {
    throw new Error('API 子代理失败：agent「' + req.agent.name + '」声明的工具都不可用（可能只写了 runAgent/attachFile 等禁用工具）');
  }

  const readOnly = isReadOnlyAgent(req.agent.tools);
  const evidence = deps.buildEvidenceImpl
    ? await deps.buildEvidenceImpl({ projectDir, jobId: req.jobId, readOnly })
    : await buildChangeEvidence({ projectDir, jobId: req.jobId, readOnly });

  const buildPrompt = deps.buildSystemPromptImpl || buildApiSystemPrompt;
  const system = buildSystemPrompt({
    ctx,
    agent: req.agent,
    projectDir,
    connection,
    allowedToolNames,
    build: buildPrompt,
  });

  // 工具轮数跟随父代理：与上下文窗口 / 最大输出一样，子代理继承父窗口的 API 连接配置。
  // 优先级：agent 声明的 maxTurns → 父代理 maxToolRounds → 兜底 150，最后钳到 1~500。
  const parentRounds = Number(connection.maxToolRounds) > 0
    ? Math.round(Number(connection.maxToolRounds))
    : FALLBACK_MAX_ROUNDS;
  const maxRounds = Math.max(
    1,
    Math.min(MAX_ROUNDS_LIMIT, Number(req.agent.maxTurns) > 0 ? Math.round(Number(req.agent.maxTurns)) : parentRounds)
  );
  let messages: ApiChatMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: buildTaskMessage(req.task, req.files, evidence, readOnly) },
  ];

  const budget = resolveContextBudget({
    contextWindow: Number(connection.contextWindow) || 131072,
    maxOutputTokens: Number(connection.maxOutputTokens) || 8192,
    toolsTokens: estimateJsonTokens(tools),
  });

  const stream = deps.streamChatImpl || streamChat;
  const executeTool = deps.executeToolImpl || executeApiToolCall;
  const writeScope = normalizeWriteScope(projectDir, req.files);
  const extraParams: Record<string, any> = {
    __agentDepth: 1,
    __agentJobId: req.jobId,
  };
  if (writeScope) extraParams.__agentWriteScope = writeScope;

  let lastText = '';
  let lastProgressAt = 0;
  const progress = (patch: { turn?: number; preview?: string; status?: string }, force = false) => {
    if (!req.onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressAt < 300) return;
    lastProgressAt = now;
    try { req.onProgress(patch); } catch (_) { /* ignore */ }
  };

  // 中断轨迹：每轮工具调用与输出都留一份，供超时/取消后父代理续做。
  const trace: SubagentTrace = { agentName: req.agent.name, round: 0, entries: [], lastText: '' };
  const loop = async (): Promise<ApiSubagentResult> => {
    for (let round = 0; round < maxRounds; round++) {
      trace.round = round;
      if (req.signal.aborted) throw new Error('子代理已被取消');
      messages = trimMessagesToBudget(messages, budget.inputBudget);
      const result: StreamChatResult = await stream({
        config: cfg.config,
        messages,
        signal: req.signal,
        tools,
        maxOutputTokens: budget.outputReserve,
        reasoningEffort: connection.reasoningEffort,
        usageReporting: connection.usageReporting,
        onText: (text, think) => {
          lastText = text || lastText;
          trace.lastText = lastText;
          progress({ preview: capText((think ? think + '\n' : '') + text, 600), status: 'running' });
        },
      });
      if (req.signal.aborted) throw new Error('子代理已被取消');
      if (result.text) {
        lastText = result.text;
        trace.lastText = lastText;
      }

      if (!result.toolCalls || result.toolCalls.length === 0) {
        const raw = result.text || lastText || '（子代理没有返回文本）';
        const text = await capResultText(raw, req.jobId);
        progress({ status: 'done', preview: capText(raw, 600) }, true);
        return { text, partial: false };
      }

      messages.push({
        role: 'assistant',
        content: result.text || null,
        tool_calls: result.toolCalls,
      });

      for (let i = 0; i < result.toolCalls.length; i++) {
        const call = result.toolCalls[i];
        if (req.signal.aborted) throw new Error('子代理已被取消');
        let exec;
        try {
          exec = await executeTool(ctx, call, req.signal, {
            silent: true,
            extraParams,
            allowedTools: allowedToolNames,
          });
        } catch (err: any) {
          // 单个工具失败不拖垮整个作业：回填错误让模型自纠或绕行
          exec = { success: false, output: 'ERROR: ' + (err && err.message ? err.message : String(err)) };
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id || ('call_' + round + '_' + i),
          content: exec.output,
        });
        // 记录到中断轨迹：工具名 + 精简后的输出（每条最多 1500 字，只留最近 60 条防爆内存）
        const toolName = (call.function && call.function.name) || 'unknown';
        trace.entries.push(
          '### [' + (round + 1) + '] ' + toolName + '\n```\n'
          + capText(String(exec.output == null ? '' : exec.output), 1_500)
          + '\n```'
        );
        if (trace.entries.length > 60) trace.entries.splice(0, trace.entries.length - 60);
        progress({
          turn: round + 1,
          status: 'running',
          preview: capText((call.function && call.function.name ? call.function.name + ': ' : '') + exec.output, 600),
        }, true);
      }
    }

    const raw = (lastText || '（子代理轮次用尽，没有最终答复）')
      + '\n\n（子代理轮次用尽：' + maxRounds + ' 轮，结果可能不完整）';
    const text = await capResultText(raw, req.jobId);
    progress({ status: 'done', preview: capText(raw, 600) }, true);
    return { text, partial: true };
  };

  try {
    return await loop();
  } catch (err: any) {
    // 中断（超时/取消/请求异常）：把已跑轨迹落盘，错误信息附路径，父代理可 read 后接着做。
    // 落盘失败不掩盖原始错误。
    const tracePath = await dumpTrace(trace, req.jobId);
    const base = (err && err.message) || String(err);
    const hint = tracePath
      ? '\n\n（中断前的执行轨迹已保存：' + tracePath + '；可 read 该文件了解子代理做到哪一步。磁盘上的文件改动是真实的，请用 git status / git diff 核对后再继续。）'
      : '';
    throw new Error(base + hint);
  }
}
