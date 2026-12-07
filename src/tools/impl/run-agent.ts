import { Tool } from '../core/Tool.js';
import type { ToolApiMeta } from '../core/Tool.js';
import { ToolResult } from '../core/ToolResult.js';
import { scanAgents } from '../../agents/index.js';
import { getPluginScanRoots } from '../../plugins/roots.js';
import { normalizeWriteScope, scopesOverlap, isReadOnlyToolList } from '../../infra/agent-scope.js';

// ========== D12：API 契约元数据 ==========
export const apiMetas: ToolApiMeta[] = [
  {
    order: 14,
    category: 'Agent',
    name: 'runAgent',
    doc: '把任务委派给一个子代理（独立上下文的 AI 对话）执行，返回子代理的最终结果摘要。适合大范围搜索/分析、独立子任务，避免污染当前上下文。同一时刻最多 3 个子代理在跑，超出会排队。可通过 files 限定子代理只能改哪些文件。',
    params: 'name: string, task: string, files?: string[]',
    returns: 'Promise<string>',
    paramDocs: {
      name: '子代理名称（见系统提示词「可用子代理」章节）',
      task: '要委派的任务描述',
      files: '可选写作用域：文件路径或 dir/**；子代理越界写入会被拒绝。审计类任务不要传',
    },
    returnsDoc: '子代理的最终文本结果',
    throws: '代理不存在、父窗口上下文缺失、执行超时或排队超时时抛出异常',
  },
  {
    order: 15,
    category: 'Agent',
    name: 'runAgents',
    doc: '并行委派多个子代理（每个独立上下文），全部完成后按顺序返回结果。适合多个互不依赖的子任务同时推进，比逐个 runAgent 快得多。同一时刻最多 3 个子代理在跑，超出的会排队等待（排队超时则报错）。每个任务可用 files 声明写作用域；同批次作用域重叠会被拒绝。',
    params: 'tasks: { name: string, task: string, files?: string[] }[]',
    returns: 'Promise<string>',
    paramDocs: {
      tasks: '任务数组，每项 { name: 子代理名, task: 任务描述, files?: 写作用域 }',
    },
    returnsDoc: '各子代理结果的汇总文本（按输入顺序）',
    throws: 'tasks 为空或格式非法、作用域重叠、父窗口上下文缺失或排队超时时抛出异常',
  },
];

/**
 * 子代理执行器（由 app 层注入，避免 tools → app 的反向依赖）。
 * 接收 { agent, task, currentWindowId, files }，返回子代理最终文本。
 */
export type AgentRunner = (args: { agent: any; task: string; currentWindowId: number; files?: string[] }) => Promise<string>;

/**
 * 判断某窗口是否子代理窗口（由 app 层注入，避免 tools → app 的反向依赖）。
 * 用于防递归：子代理窗口不能再调 runAgent。
 */
export type SubagentChecker = (windowId: number) => boolean;

let _runner: AgentRunner | null = null;
let _isSubagentWindow: SubagentChecker | null = null;

/** 由 app 层注入子代理执行实现 */
export function injectAgentRunner(fn: AgentRunner): void {
  _runner = fn;
}

/** 由 app 层注入"是否子代理窗口"判定（防递归用） */
export function injectSubagentChecker(fn: SubagentChecker): void {
  _isSubagentWindow = fn;
}

/** API 子代理内部会注入 __agentDepth=1；网页子代理另有窗口判定，两者都要拦 */
function isNestedAgentCall(params: any): boolean {
  return Number(params && params.__agentDepth) >= 1;
}

function parseFiles(raw: any): { files?: string[]; error?: string } {
  if (raw === undefined || raw === null) return {};
  if (!Array.isArray(raw)) return { error: 'files 必须是字符串数组' };
  const files: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return { error: 'files 必须是非空字符串数组' };
    }
    files.push(item.trim());
  }
  return { files };
}

class RunAgentsTool extends Tool {
  constructor() {
    super(
      'runAgents',
      '并行委派多个子代理（各自独立上下文），全部完成后按顺序返回结果。',
      {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: '任务数组，每项 { name: 子代理名, task: 任务描述, files?: 写作用域 }',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: '子代理名称' },
                task: { type: 'string', description: '任务描述；必须自包含' },
                files: {
                  type: 'array',
                  items: { type: 'string' },
                  description: '可选写作用域：文件路径或 dir/**；同批次任务不要重叠。只读审计任务不要传',
                },
              },
              required: ['name', 'task'],
            },
          },
        },
        required: ['tasks'],
        additionalProperties: false,
      },
      'runAgents(tasks)'
    );
  }

  getPromptSection() {
    return {
      name: 'tool:runAgents',
      order: 114,
      text: '使用 runAgents(tasks) 并行委派多个子代理（tasks 是 { name, task, files? } 数组）。适合多个互不依赖的子任务同时推进，比逐个 runAgent 快。全部完成后按顺序返回结果。**并行改同一项目时，每个任务用 files 声明互不重叠的写作用域（文件或 dir/**）；同批次重叠会被直接拒绝。**只读审计任务不要传 files，子代理会自动拿到父代理改动的 git diff。注意：同一时刻最多 3 个子代理在跑，超出的会排队等待（排队超时则报错），不要一次委派过多。**重要：子代理完全无记忆，每个 task 必须自包含（用户目标 + 修复逻辑 + 待检文件绝对路径），否则会因找不到上下文而卡死。**',
    };
  }

  async execute(params: any): Promise<ToolResult> {
    const { tasks, projectDir, currentWindowId } = params;
    if (!Array.isArray(tasks) || tasks.length === 0) return ToolResult.error('tasks 必填且为非空数组');
    if (typeof currentWindowId !== 'number') return ToolResult.error('缺少窗口上下文');
    if (isNestedAgentCall(params)) return ToolResult.error('子代理不允许再调用 runAgents（防递归）');
    try {
      if (_isSubagentWindow && _isSubagentWindow(currentWindowId)) {
        return ToolResult.error('子代理不允许再调用 runAgents（防递归）');
      }
    } catch (_) { /* ignore */ }
    if (!_runner) return ToolResult.error('子代理执行器未初始化');

    const agents = scanAgents(projectDir || null, getPluginScanRoots().agentDirs);
    const prepared: Array<{ index: number; name: string; task: string; files?: string[]; scope?: string[]; readOnly: boolean }> = [];
    const invalid: string[] = [];

    // 先整体校验，再并发：避免一半任务开跑、一半参数错误
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i] || {};
      const name = typeof t.name === 'string' ? t.name.trim() : '';
      const task = typeof t.task === 'string' ? t.task.trim() : '';
      if (!name || !task) {
        invalid.push('任务 #' + (i + 1) + ' 缺 name 或 task');
        continue;
      }
      const agent = agents.find((a) => a.name === name);
      if (!agent) {
        invalid.push('任务 #' + (i + 1) + ' 未找到子代理: ' + name);
        continue;
      }
      const parsed = parseFiles(t.files);
      if (parsed.error) {
        invalid.push('任务 #' + (i + 1) + ' ' + parsed.error);
        continue;
      }
      const readOnly = isReadOnlyToolList(agent.tools);
      prepared.push({
        index: i,
        name,
        task,
        files: readOnly ? undefined : parsed.files,
        scope: readOnly ? undefined : normalizeWriteScope(projectDir || undefined, parsed.files),
        readOnly,
      });
    }
    if (invalid.length > 0) return ToolResult.error('runAgents 参数错误：' + invalid.join('；'));

    // 并行写任务必须各自声明写作用域：否则两个代理都可能改同一文件，
    // 文件锁只能保证不撕裂，救不了「后写覆盖前写」。
    const writable = prepared.filter((p) => !p.readOnly);
    if (prepared.length > 1 && writable.length > 1) {
      const missing = writable.filter((p) => !p.files || p.files.length === 0);
      if (missing.length > 0) {
        return ToolResult.error(
          'runAgents 并行写任务必须声明 files 写作用域：'
          + missing.map((p) => '任务 #' + (p.index + 1) + '「' + p.name + '」').join('、')
          + '。只读审计任务不需要 files。'
        );
      }
    }

    // 同批次写作用域重叠：并行改同一文件必然有一方白干，派活前直接拒绝
    for (let i = 0; i < prepared.length; i++) {
      for (let j = i + 1; j < prepared.length; j++) {
        if (scopesOverlap(prepared[i].scope, prepared[j].scope)) {
          return ToolResult.error(
            'runAgents 写作用域重叠：任务 #' + (prepared[i].index + 1) + '「' + prepared[i].name + '」与任务 #'
            + (prepared[j].index + 1) + '「' + prepared[j].name + '」会改同一范围。'
            + '请拆成互不重叠的文件/目录，或改成串行 runAgent。'
          );
        }
      }
    }

    const jobs = prepared.map((p) => Promise.resolve()
      .then(() => _runner!({
        agent: agents.find((a) => a.name === p.name),
        task: p.task,
        currentWindowId,
        files: p.files,
      }))
      .then((text) => ({ index: p.index, name: p.name, ok: true, text }))
      .catch((err: any) => ({ index: p.index, name: p.name, ok: false, text: '执行失败: ' + (err && err.message ? err.message : err) })));

    const results = await Promise.all(jobs);
    results.sort((a, b) => a.index - b.index);
    const lines = results.map((r) => {
      const head = '### ' + r.name + (r.ok ? '' : '（失败）');
      return head + '\n' + r.text;
    });
    return ToolResult.success(lines.join('\n\n'));
  }
}

class RunAgentTool extends Tool {
  constructor() {
    super(
      'runAgent',
      '把任务委派给子代理（独立上下文的 AI 对话），返回结果摘要。适合大范围搜索/分析、独立子任务。同一时刻最多 3 个子代理在跑，超出会排队。',
      {
        type: 'object',
        properties: {
          name: { type: 'string', description: '子代理名称（见「可用子代理」章节）' },
          task: { type: 'string', description: '要委派的任务描述；必须自包含' },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: '可选写作用域：文件路径或 dir/**；越界写入会被拒绝。只读审计任务不要传',
          },
        },
        required: ['name', 'task'],
        additionalProperties: false,
      },
      'runAgent(name, task, files?)'
    );
  }

  getPromptSection() {
    return {
      name: 'tool:runAgent',
      order: 113,
      text: '使用 runAgent(name, task, files?) 把任务委派给子代理。子代理在独立上下文中完成，只把结果摘要返回。并行改同一项目时用 files 声明写作用域（文件或 dir/**），越界写入会被拒绝；只读审计不要传 files，子代理会自动拿到 git diff。同一时刻最多 3 个子代理在跑，超出会排队。**重要：子代理完全无记忆，task 必须自包含（用户目标 + 修复逻辑 + 待检文件绝对路径），否则会因找不到上下文而卡死。**',
    };
  }

  async execute(params: any): Promise<ToolResult> {
    const { name, task, files, projectDir, currentWindowId } = params;
    if (!name || !task) return ToolResult.error('name 和 task 必填');
    if (typeof currentWindowId !== 'number') return ToolResult.error('缺少窗口上下文');
    if (isNestedAgentCall(params)) return ToolResult.error('子代理不允许再调用 runAgent（防递归）');
    // 防递归：子代理窗口不能再调 runAgent（判定函数由 app 层注入）
    try {
      if (_isSubagentWindow && _isSubagentWindow(currentWindowId)) {
        return ToolResult.error('子代理不允许再调用 runAgent（防递归）');
      }
    } catch (_) { /* ignore */ }

    const parsedFiles = parseFiles(files);
    if (parsedFiles.error) return ToolResult.error(parsedFiles.error);

    // 找代理定义（含插件贡献的代理）
    const agents = scanAgents(projectDir || null, getPluginScanRoots().agentDirs);
    const agent = agents.find((a) => a.name === name);
    if (!agent) return ToolResult.error('未找到子代理: ' + name);

    if (!_runner) return ToolResult.error('子代理执行器未初始化');

    try {
      const text = await _runner({ agent, task, currentWindowId, files: parsedFiles.files });
      return ToolResult.success(text);
    } catch (err: any) {
      return ToolResult.error('子代理执行失败: ' + err.message);
    }
  }
}

/** JsRunner 沙箱注入 */
export function bootstrap(__call: any): void {
  (globalThis as any).runAgent = async function (name: any, task: any, files: any) {
    return await __call('runAgent', { name, task, files });
  };
  (globalThis as any).runAgents = async function (tasks: any) {
    return await __call('runAgents', { tasks });
  };
}

export { RunAgentTool, RunAgentsTool };
