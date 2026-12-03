'use strict';
/**
 * cuckoo-js 循环测试：模型只写代码块，本地执行，结果以普通 user 消息回传。
 * 不发送 native tools/tool_calls；最终回答和工具轮次必须分开标记。
 */
import { test, vi } from 'vitest';
import assert from 'node:assert';

const h = vi.hoisted(() => ({
  streamImpl: null,
  execImpl: null,
  streams: [],
  execs: [],
}));

vi.mock('../../src/api-transport/client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    streamChat: (...args) => h.streamImpl(...args),
  };
});

vi.mock('../../src/api-transport/cuckoo-js-exec.js', () => ({
  ALLOWED_TOOLS: ['bash', 'read'],
  executeCuckooJs: (...args) => h.execImpl(...args),
}));

vi.mock('../../src/api-transport/attachments.js', () => ({
  materializeMessages: async (messages) => messages,
}));

vi.mock('../../src/api-transport/cuckoo-js.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    formatCuckooResult: (result) => 'RESULT: ' + (result.output || result.error),
  };
});

function makeState() {
  const ac = new AbortController();
  return {
    sessionId: 's1',
    title: 't',
    createdAt: 1,
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'do it' }],
    controller: ac,
    projectDir: 'D:\\work',
    turn: null,
    pendingReset: false,
    systemKey: '',
    visionUnsupported: false,
    disposed: false,
    usageTotal: {},
  };
}

function makeRuntime(overrides = {}) {
  return {
    config: { baseUrl: 'http://x', model: 'aws' },
    connection: { vision: false, reasoningEffort: 'auto', usageReporting: 'off' },
    toolsEnabled: true,
    maxToolRounds: 2,
    budget: { inputBudget: 100000, outputReserve: 4096 },
    systemPrompt: 'sys',
    systemKey: 'k',
    toolMode: 'cuckoo-js',
    ...overrides,
  };
}

function makeHooks() {
  const events = [];
  return {
    events,
    persist: () => {},
    trimHistory: () => {},
    uiDropped: () => false,
    emit: (_ctx, payload) => events.push(payload),
  };
}

test('最终纯文本：不执行工具，不带 native tools，原样结束', async () => {
  h.streams = [];
  h.execs = [];
  h.streamImpl = async (opts) => {
    h.streams.push(opts);
    return { text: '最终答案', think: '想一下', usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } };
  };
  h.execImpl = async (...args) => { h.execs.push(args); return { success: true, output: 'x' }; };
  const { runCuckooJsTurn } = await import('../../src/api-transport/cuckoo-js-loop.js');
  const state = makeState();
  const hooks = makeHooks();
  const r = await runCuckooJsTurn({ ctx: {}, state, controller: state.controller, runtime: makeRuntime(), hooks });
  assert.equal(r.success, true);
  assert.equal(r.text, '最终答案');
  assert.equal(h.execs.length, 0);
  assert.equal(h.streams[0].tools, undefined);
  assert.equal(h.streams[0].conversationId, 'cuckoo-js:s1');
  assert.equal(state.messages.at(-1).role, 'assistant');
  assert.equal(state.messages.at(-1).content, '最终答案');
  assert.equal(state.messages.at(-1).think, '想一下', '思考内容必须随 assistant 落盘，重载后才能回放');
  const usageEvent = hooks.events.find((e) => e.type === 'usage');
  assert.ok(usageEvent, '必须发出 usage 事件');
  assert.equal(usageEvent.estimated, false);
  assert.deepEqual(usageEvent.total, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
});

test('cuckoo-js 不把 system 原样发给网页模型，避免被判 prompt injection', async () => {
  h.streams = [];
  h.execs = [];
  h.streamImpl = async (opts) => {
    h.streams.push(opts);
    return { text: '好', think: '' };
  };
  h.execImpl = async () => ({ success: true, output: 'x' });
  const { runCuckooJsTurn } = await import('../../src/api-transport/cuckoo-js-loop.js');
  const state = makeState();
  const r = await runCuckooJsTurn({ ctx: {}, state, controller: state.controller, runtime: makeRuntime(), hooks: makeHooks() });
  assert.equal(r.success, true);
  const sent = h.streams[0].messages;
  assert.equal(sent.some((m) => m.role === 'system'), false, '不能发送 system role');
  assert.equal(sent[0].role, 'user');
  assert.equal(sent[0].content, 'sys');
  assert.equal(state.messages[0].role, 'system', '本地历史仍保留 system，不能被改写');
});

test('代码块执行后把结果作为 internal user 回传，再请求下一轮', async () => {
  h.streams = [];
  h.execs = [];
  h.streamImpl = async (opts) => {
    h.streams.push(opts);
    if (h.streams.length === 1) {
      return { text: '先跑一下\n```cuckoo\nawait bash("dir")\n```\n' };
    }
    return { text: '跑完了，目录有文件' };
  };
  h.execImpl = async (...args) => { h.execs.push(args); return { success: true, output: 'a.txt' }; };
  const { runCuckooJsTurn } = await import('../../src/api-transport/cuckoo-js-loop.js');
  const state = makeState();
  const hooks = makeHooks();
  const r = await runCuckooJsTurn({ ctx: {}, state, controller: state.controller, runtime: makeRuntime({ maxToolRounds: 3 }), hooks });
  assert.equal(r.success, true);
  assert.equal(h.execs.length, 1);
  assert.equal(h.execs[0][1], 'await bash("dir")');
  assert.equal(h.execs[0][2], 'D:\\work');
  assert.equal(h.execs[0][3], 's1');
  const internal = state.messages.find((m) => m.role === 'user' && m.internal);
  assert.ok(internal, '工具结果必须写成 internal user 消息');
  assert.match(internal.content, /RESULT: a.txt/);
  assert.equal(state.messages.some((m) => m.role === 'tool'), false);
  assert.equal(h.streams[1].tools, undefined);
});

test('同一轮多个 cuckoo 块合并成一条 user 结果，避免 3000 续接只发最后一条', async () => {
  h.streams = [];
  h.execs = [];
  h.streamImpl = async (opts) => {
    h.streams.push(opts);
    if (h.streams.length === 1) {
      return { text: '```cuckoo\nawait bash("a")\n```\n```cuckoo\nawait bash("b")\n```' };
    }
    return { text: '两块都跑完了' };
  };
  const outputs = ['A', 'B'];
  h.execImpl = async (...args) => { h.execs.push(args); return { success: true, output: outputs[h.execs.length - 1] }; };
  const { runCuckooJsTurn } = await import('../../src/api-transport/cuckoo-js-loop.js');
  const state = makeState();
  const hooks = makeHooks();
  const r = await runCuckooJsTurn({ ctx: {}, state, controller: state.controller, runtime: makeRuntime({ maxToolRounds: 3 }), hooks });
  assert.equal(r.success, true);
  assert.equal(h.execs.length, 2);
  const internalUsers = state.messages.filter((m) => m.role === 'user' && m.internal);
  assert.equal(internalUsers.length, 1);
  assert.match(internalUsers[0].content, /【第 1\/2 块 · 成功】\nA/);
  assert.match(internalUsers[0].content, /【第 2\/2 块 · 成功】\nB/);
  assert.ok(internalUsers[0].content.indexOf('第 1/2 块') < internalUsers[0].content.indexOf('第 2/2 块'));
  assert.equal(h.streams[1].tools, undefined);
});

test('多块中某块失败时逐块标记失败，不把整条结果伪造成成功', async () => {
  h.streams = [];
  h.execs = [];
  h.streamImpl = async (opts) => {
    h.streams.push(opts);
    if (h.streams.length === 1) {
      return { text: '```run\nawait bash("a")\n```\n```run\nawait bash("b")\n```' };
    }
    return { text: '收到' };
  };
  h.execImpl = async (...args) => {
    h.execs.push(args);
    return h.execs.length === 1
      ? { success: true, output: 'A-OK' }
      : { success: false, error: 'B-FAIL' };
  };
  const { runCuckooJsTurn } = await import('../../src/api-transport/cuckoo-js-loop.js');
  const state = makeState();
  const r = await runCuckooJsTurn({ ctx: {}, state, controller: state.controller, runtime: makeRuntime({ maxToolRounds: 3 }), hooks: makeHooks() });
  assert.equal(r.success, true);
  const merged = state.messages.find((m) => m.role === 'user' && m.internal).content;
  assert.match(merged, /成功 1 块，失败 1 块/);
  assert.match(merged, /【第 1\/2 块 · 成功】\nA-OK/);
  assert.match(merged, /【第 2\/2 块 · 失败】\nERROR: B-FAIL/);
});

test('脚本跑完但命令非零退出时，该块标记失败（node --test 失败不能算成功）', async () => {
  h.streams = [];
  h.execs = [];
  h.streamImpl = async (opts) => {
    h.streams.push(opts);
    if (h.streams.length === 1) {
      return { text: '```run\nawait bash("node --test")\n```\n```run\nawait bash("echo ok")\n```' };
    }
    return { text: '收到' };
  };
  h.execImpl = async (...args) => {
    h.execs.push(args);
    return h.execs.length === 1
      ? { success: true, output: 'not ok 1 - 只汇总 paid 订单\n8 !== 6\n[exit code: 1]' }
      : { success: true, output: 'ok' };
  };
  const { runCuckooJsTurn } = await import('../../src/api-transport/cuckoo-js-loop.js');
  const state = makeState();
  const hooks = makeHooks();
  const r = await runCuckooJsTurn({ ctx: {}, state, controller: state.controller, runtime: makeRuntime({ maxToolRounds: 3 }), hooks });
  assert.equal(r.success, true);
  const merged = state.messages.find((m) => m.role === 'user' && m.internal).content;
  assert.match(merged, /成功 1 块，失败 1 块/);
  assert.match(merged, /【第 1\/2 块 · 失败】\nnot ok 1/);
  assert.match(merged, /\[exit code: 1\]/);
  assert.match(merged, /【第 2\/2 块 · 成功】\nok/);
  const ends = hooks.events.filter((e) => e.type === 'tool-end');
  assert.equal(ends[0].success, false, 'UI 卡片也必须标失败');
  assert.equal(ends[1].success, true);
});

test('toolsEnabled=false 时只提示，不执行代码块', async () => {
  h.streams = [];
  h.execs = [];
  h.streamImpl = async () => ({ text: '```cuckoo\nawait bash("dir")\n```' });
  h.execImpl = async (...args) => { h.execs.push(args); return { success: true, output: 'x' }; };
  const { runCuckooJsTurn } = await import('../../src/api-transport/cuckoo-js-loop.js');
  const state = makeState();
  const hooks = makeHooks();
  const r = await runCuckooJsTurn({ ctx: {}, state, controller: state.controller, runtime: makeRuntime({ toolsEnabled: false }), hooks });
  assert.equal(r.success, false);
  assert.equal(r.code, 'tools_disabled');
  assert.equal(h.execs.length, 0);
});

test('达到最大工具轮次后停止，不无限循环', async () => {
  h.streams = [];
  h.execs = [];
  h.streamImpl = async () => ({ text: '```cuckoo\nawait bash("dir")\n```' });
  h.execImpl = async (...args) => { h.execs.push(args); return { success: true, output: 'x' }; };
  const { runCuckooJsTurn } = await import('../../src/api-transport/cuckoo-js-loop.js');
  const state = makeState();
  const hooks = makeHooks();
  const r = await runCuckooJsTurn({ ctx: {}, state, controller: state.controller, runtime: makeRuntime({ maxToolRounds: 1 }), hooks });
  assert.equal(r.success, false);
  assert.equal(r.code, 'rounds_limit');
  assert.equal(h.execs.length, 1);
  assert.equal(state.turn, null);
});

test('未闭合的 cuckoo 块不执行，也不把原始代码写进可见历史', async () => {
  h.streams = [];
  h.execs = [];
  h.streamImpl = async () => ({ text: '```cuckoo\nawait bash("dir")' });
  h.execImpl = async (...args) => { h.execs.push(args); return { success: true, output: 'x' }; };
  const { runCuckooJsTurn } = await import('../../src/api-transport/cuckoo-js-loop.js');
  const state = makeState();
  const hooks = makeHooks();
  const r = await runCuckooJsTurn({ ctx: {}, state, controller: state.controller, runtime: makeRuntime({ maxToolRounds: 2 }), hooks });
  assert.equal(r.success, true);
  assert.equal(h.execs.length, 0);
  assert.match(r.text, /未闭合/);
  const last = state.messages.at(-1);
  assert.equal(last.role, 'assistant');
  assert.match(last.displayText, /未闭合/);
  assert.doesNotMatch(last.displayText, /await bash/);
});

test('未闭合的 run 块同样不执行，且给出明确提示', async () => {
  h.streams = [];
  h.execs = [];
  h.streamImpl = async () => ({ text: '```run\nawait bash("dir")' });
  h.execImpl = async (...args) => { h.execs.push(args); return { success: true, output: 'x' }; };
  const { runCuckooJsTurn } = await import('../../src/api-transport/cuckoo-js-loop.js');
  const state = makeState();
  const hooks = makeHooks();
  const r = await runCuckooJsTurn({ ctx: {}, state, controller: state.controller, runtime: makeRuntime({ maxToolRounds: 2 }), hooks });
  assert.equal(r.success, true);
  assert.equal(h.execs.length, 0);
  assert.match(r.text, /未闭合/);
  assert.match(r.text, /run/);
  const last = state.messages.at(-1);
  assert.match(last.displayText, /未闭合/);
  assert.doesNotMatch(last.displayText, /await bash/);
});

test('网关不返回 usage 时标记为估算，不伪装成精确 token', async () => {
  h.streams = [];
  h.execs = [];
  h.streamImpl = async () => ({ text: '没有 usage 的回答', think: '想' });
  h.execImpl = async () => ({ success: true, output: 'x' });
  const { runCuckooJsTurn } = await import('../../src/api-transport/cuckoo-js-loop.js');
  const state = makeState();
  const hooks = makeHooks();
  const r = await runCuckooJsTurn({ ctx: {}, state, controller: state.controller, runtime: makeRuntime(), hooks });
  assert.equal(r.success, true);
  const usageEvent = hooks.events.find((e) => e.type === 'usage');
  assert.ok(usageEvent);
  assert.equal(usageEvent.estimated, true);
  assert.equal(usageEvent.usage.estimated, true);
  assert.ok(usageEvent.usage.total_tokens > 0);
  assert.deepEqual(usageEvent.total, {}, '估算值不能写进真实累计');
});
