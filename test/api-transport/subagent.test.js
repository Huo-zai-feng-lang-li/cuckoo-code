'use strict';
import { test, vi } from 'vitest';
import assert from 'node:assert';

vi.mock('../../src/app/ui-prefs.js', () => ({
  readPrefs: () => ({}),
  getApiConnection: () => ({}),
}));
vi.mock('../../src/api-transport/system-prompt.js', () => ({
  buildApiSystemPrompt: () => 'SYSTEM',
}));

import { runApiSubagent } from '../../src/api-transport/subagent.js';

const root = process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj';

function connection(overrides = {}) {
  return {
    baseUrl: 'https://example.com/v1',
    apiKey: 'k',
    model: 'test-model',
    toolsEnabled: true,
    toolMode: 'native',
    contextWindow: 128000,
    maxOutputTokens: 1024,
    reasoningEffort: 'auto',
    usageReporting: 'off',
    systemPrompt: '',
    ...overrides,
  };
}

function tool(name) {
  return { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } };
}

function makeCtx() {
  return { profileId: 'p1', sessionStore: { state: { selectedProjectDir: root } } };
}

test('API 子代理使用独立上下文、按 agent 工具白名单过滤并回填 tool 消息', async () => {
  const seen = { streams: [], execs: [] };
  const results = [
    {
      text: '',
      think: '',
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"filePath":"a.ts"}' } }],
    },
    { text: 'FINAL', think: '', finishReason: 'stop', toolCalls: [] },
  ];

  const result = await runApiSubagent({
    ctx: makeCtx(),
    agent: { name: 'reviewer', systemPrompt: 'ROLE', tools: ['read'], maxTurns: 5 },
    task: '检查 a.ts',
    jobId: -1,
    signal: new AbortController().signal,
  }, {
    readConnectionImpl: () => ({ connection: connection() }),
    buildToolsImpl: () => [tool('read'), tool('write'), tool('runAgent')],
    buildSystemPromptImpl: () => 'SYSTEM',
    buildEvidenceImpl: async () => 'EVIDENCE',
    streamChatImpl: async (opts) => {
      seen.streams.push(opts);
      return results.shift();
    },
    executeToolImpl: async (_ctx, call, _signal, opts) => {
      seen.execs.push({ call, opts });
      return { success: true, output: 'tool-ok' };
    },
  });

  assert.equal(result.text, 'FINAL');
  assert.equal(result.partial, false);
  assert.deepEqual(seen.streams[0].tools.map((t) => t.function.name), ['read']);
  assert.equal(seen.execs.length, 1);
  assert.equal(seen.execs[0].opts.silent, true);
  assert.deepEqual(Array.from(seen.execs[0].opts.allowedTools), ['read']);
  assert.equal(seen.execs[0].opts.extraParams.__agentDepth, 1);

  const messages = seen.streams[1].messages;
  assert.equal(messages[0].role, 'system');
  assert.ok(messages[0].content.startsWith('SYSTEM'));
  assert.ok(messages[0].content.includes('ROLE'));
  assert.equal(messages[1].role, 'user');
  assert.ok(messages[1].content.includes('检查 a.ts'));
  assert.ok(messages[1].content.includes('EVIDENCE'));
  assert.equal(messages[2].role, 'assistant');
  assert.equal(messages[3].role, 'tool');
  assert.equal(messages[3].content, 'tool-ok');
});

/**
 * 需求 142：子代理工具轮数跟随父代理配置（与上下文窗口/最大输出同一继承策略）。
 * 旧实现用独立常量 DEFAULT_MAX_ROUNDS=20 / HARD_MAX_ROUNDS=50，
 * 导致主代理设 300 轮时子代理仍只有 20，且 maxTurns:100 被静默压到 50。
 */
async function runWithRounds(agentOverrides, connectionOverrides, stopAfter) {
  let rounds = 0;
  await runApiSubagent({
    ctx: makeCtx(),
    agent: { name: 'a', tools: ['read'], ...agentOverrides },
    task: 't',
    jobId: -9,
    signal: new AbortController().signal,
  }, {
    readConnectionImpl: () => ({ connection: connection(connectionOverrides) }),
    buildToolsImpl: () => [tool('read')],
    buildSystemPromptImpl: () => 'SYSTEM',
    buildEvidenceImpl: async () => 'EVIDENCE',
    streamChatImpl: async () => {
      rounds++;
      // 超过 stopAfter 轮后返回最终答复，避免用例真跑满 500 轮
      if (rounds > stopAfter) return { text: 'stop', think: '', finishReason: 'stop', toolCalls: [] };
      return {
        text: 'r' + rounds,
        think: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c' + rounds, type: 'function', function: { name: 'read', arguments: '{}' } }],
      };
    },
    executeToolImpl: async () => ({ success: true, output: 'ok' }),
  });
  return rounds;
}

test('未声明 maxTurns 时轮数跟随父代理 maxToolRounds（不再是固定 20）', async () => {
  const rounds = await runWithRounds({}, { maxToolRounds: 30 }, 100);
  assert.equal(rounds, 30, '父代理配 30 轮 → 跑满 30 轮');
});

test('父代理配置较大时子代理不再被旧硬顶 50 压制', async () => {
  const rounds = await runWithRounds({}, { maxToolRounds: 60 }, 100);
  assert.equal(rounds, 60, '应允许 60 轮（旧实现会被 50 截断）');
});

test('agent 声明的 maxTurns 优先于父代理配置', async () => {
  const rounds = await runWithRounds({ maxTurns: 3 }, { maxToolRounds: 200 }, 100);
  assert.equal(rounds, 3, 'maxTurns=3 应生效，不受父代理 200 影响');
});

test('maxTurns 超过 500 时被钳到 500（与主代理上限一致）', async () => {
  const rounds = await runWithRounds({ maxTurns: 9999 }, { maxToolRounds: 150 }, 60);
  assert.equal(rounds, 61, '截止在 stopAfter=60 之后一轮，证明未被旧硬顶 50 卡住');
});

test('父代理未配置 maxToolRounds 时回退 150', async () => {
  const rounds = await runWithRounds({}, {}, 160);
  assert.equal(rounds, 150, '未配置应回退父代理默认 150');
});

test('轮次用尽返回 partial，并标注不完整', async () => {
  let rounds = 0;
  const result = await runApiSubagent({
    ctx: makeCtx(),
    agent: { name: 'looper', tools: ['read'], maxTurns: 2 },
    task: '一直调用工具',
    jobId: -2,
    signal: new AbortController().signal,
  }, {
    readConnectionImpl: () => ({ connection: connection() }),
    buildToolsImpl: () => [tool('read')],
    buildSystemPromptImpl: () => 'SYSTEM',
    buildEvidenceImpl: async () => 'EVIDENCE',
    streamChatImpl: async () => {
      rounds++;
      return {
        text: 'round ' + rounds,
        think: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c' + rounds, type: 'function', function: { name: 'read', arguments: '{}' } }],
      };
    },
    executeToolImpl: async () => ({ success: true, output: 'ok' }),
  });

  assert.equal(rounds, 2);
  assert.equal(result.partial, true);
  assert.ok(result.text.includes('轮次用尽'));
});

test('声明 files 时把绝对作用域注入工具参数', async () => {
  let extra = null;
  let round = 0;
  await runApiSubagent({
    ctx: makeCtx(),
    agent: { name: 'writer', tools: ['read', 'edit'] },
    task: '改 a.ts',
    files: ['src/a.ts'],
    jobId: -3,
    signal: new AbortController().signal,
  }, {
    readConnectionImpl: () => ({ connection: connection() }),
    buildToolsImpl: () => [tool('read'), tool('edit')],
    buildSystemPromptImpl: () => 'SYSTEM',
    buildEvidenceImpl: async () => 'EVIDENCE',
    streamChatImpl: async () => {
      round++;
      if (round === 1) {
        return {
          text: '',
          think: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c1', type: 'function', function: { name: 'edit', arguments: '{}' } }],
        };
      }
      return { text: 'done', think: '', finishReason: 'stop', toolCalls: [] };
    },
    executeToolImpl: async (_ctx, _call, _signal, opts) => {
      extra = opts.extraParams;
      return { success: true, output: 'ok' };
    },
  });

  assert.equal(extra.__agentDepth, 1);
  assert.equal(extra.__agentWriteScope.length, 1);
  assert.ok(extra.__agentWriteScope[0].endsWith('/src/a.ts'));
});

test('只读 agent 判定传给证据采集，且不注入写作用域', async () => {
  let readOnly = null;
  await runApiSubagent({
    ctx: makeCtx(),
    agent: { name: 'code-reviewer', tools: ['read', 'grep'] },
    task: '审计',
    jobId: -4,
    signal: new AbortController().signal,
  }, {
    readConnectionImpl: () => ({ connection: connection() }),
    buildToolsImpl: () => [tool('read'), tool('grep')],
    buildSystemPromptImpl: () => 'SYSTEM',
    buildEvidenceImpl: async (opts) => {
      readOnly = opts.readOnly;
      return 'EVIDENCE';
    },
    streamChatImpl: async () => ({ text: 'ok', think: '', finishReason: 'stop', toolCalls: [] }),
    executeToolImpl: async () => ({ success: true, output: 'ok' }),
  });
  assert.equal(readOnly, true);
});

test('已取消的 signal 直接失败，不发请求', async () => {
  const ac = new AbortController();
  ac.abort();
  let streams = 0;
  await assert.rejects(
    runApiSubagent({
      ctx: makeCtx(),
      agent: { name: 'x', tools: ['read'] },
      task: 'x',
      jobId: -5,
      signal: ac.signal,
    }, {
      readConnectionImpl: () => ({ connection: connection() }),
      buildToolsImpl: () => [tool('read')],
      buildSystemPromptImpl: () => 'SYSTEM',
      buildEvidenceImpl: async () => 'EVIDENCE',
      streamChatImpl: async () => {
        streams++;
        return { text: '', think: '', finishReason: 'stop', toolCalls: [] };
      },
      executeToolImpl: async () => ({ success: true, output: 'ok' }),
    }),
    /取消/
  );
  assert.equal(streams, 0);
});

test('cuckoo-js 模式明确拒绝', async () => {
  await assert.rejects(
    runApiSubagent({
      ctx: makeCtx(),
      agent: { name: 'x', tools: ['read'] },
      task: 'x',
      jobId: -6,
      signal: new AbortController().signal,
    }, {
      readConnectionImpl: () => ({ connection: connection({ toolMode: 'cuckoo-js' }) }),
      buildToolsImpl: () => [tool('read')],
      buildSystemPromptImpl: () => 'SYSTEM',
      buildEvidenceImpl: async () => 'EVIDENCE',
    }),
    /native/
  );
});

test('中断（超时/取消）时把已跑轨迹落盘，错误信息带可读取路径', async () => {
  const fs = await import('node:fs');
  const ac = new AbortController();
  // 第 1 轮：返回一个工具调用并执行成功；随后用户中止 → 应抛错并落盘轨迹
  let streams = 0;
  const err = await runApiSubagent({
    ctx: makeCtx(),
    agent: { name: 'worker', tools: ['read'], maxTurns: 5 },
    task: '分析项目',
    jobId: -77,
    signal: ac.signal,
  }, {
    readConnectionImpl: () => ({ connection: connection() }),
    buildToolsImpl: () => [tool('read')],
    buildSystemPromptImpl: () => 'SYSTEM',
    buildEvidenceImpl: async () => 'EVIDENCE',
    streamChatImpl: async () => {
      streams++;
      if (streams === 1) {
        return {
          text: '我先读一下配置',
          think: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"filePath":"a.ts"}' } }],
        };
      }
      return { text: 'done', think: '', finishReason: 'stop', toolCalls: [] };
    },
    executeToolImpl: async () => {
      // 工具执行后立刻中止，模拟超时/用户停止
      ac.abort();
      return { success: true, output: 'FILE_CONTENT_SHOULD_BE_IN_TRACE' };
    },
  }).then(() => null, (e) => e);

  assert.ok(err, '中断时应抛错');
  assert.match(err.message, /取消|超时/);
  const m = err.message.match(/轨迹已保存：(.+?\.md)/);
  assert.ok(m, '错误信息应包含轨迹文件路径：' + err.message);
  const tracePath = m[1].trim();
  assert.ok(fs.existsSync(tracePath), '轨迹文件应真实存在：' + tracePath);
  const content = fs.readFileSync(tracePath, 'utf-8');
  assert.match(content, /worker/, '轨迹应含代理名');
  assert.match(content, /read/, '轨迹应含执行的工具名');
  assert.match(content, /FILE_CONTENT_SHOULD_BE_IN_TRACE/, '轨迹应含工具输出');
  assert.match(content, /我先读一下配置/, '轨迹应含中断前的模型文本');
  // 清理
  try { fs.unlinkSync(tracePath); } catch { /* ignore */ }
});
