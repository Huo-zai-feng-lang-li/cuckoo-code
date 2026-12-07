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
