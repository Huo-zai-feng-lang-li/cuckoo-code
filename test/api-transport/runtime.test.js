'use strict';
import { test, vi } from 'vitest';
import assert from 'node:assert';

const h = vi.hoisted(() => ({
  streamImpl: null,
  executeImpl: null,
  materializeImpl: null,
  cuckooImpl: null,
  titleImpl: null,
  toolMode: 'native',
  snapToolMode: null,
  sent: [],
  loadMessages: [],
  createdOpts: null,
  savedMessages: null,
  savedOpts: null,
  titleUpdates: [],
  titleArgs: null,
  snapTitle: null,
  snapTitleSource: null,
}));

vi.mock('../../src/api-transport/client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    streamChat: (...args) => h.streamImpl(...args),
  };
});

vi.mock('../../src/api-transport/tool-loop.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    buildOpenAiTools: () => [],
    executeApiToolCall: (...args) => h.executeImpl(...args),
    formatToolCall: (call) => call.function.name + '(...)',
  };
});

vi.mock('../../src/api-transport/cuckoo-js-loop.js', () => ({
  runCuckooJsTurn: (...args) => h.cuckooImpl(...args),
}));

vi.mock('../../src/app/ui-prefs.js', () => ({
  readPrefs: () => ({
    apiTransport: {
      baseUrl: 'http://127.0.0.1:3000/v1',
      apiKey: '',
      model: 'm',
      toolsEnabled: true,
      maxToolRounds: 2,
    },
    promptEnhancer: {},
  }),
  getApiConnection: () => ({
    baseUrl: 'http://127.0.0.1:3000/v1',
    apiKey: '',
    model: 'm',
    toolsEnabled: true,
    maxToolRounds: 2,
    contextWindow: 131072,
    maxOutputTokens: 8192,
    autoCompact: h.autoCompact !== false,
    reasoningEffort: 'auto',
    vision: true,
    systemPrompt: '',
    usageReporting: 'off',
    toolMode: h.toolMode,
  }),
}));

vi.mock('../../src/api-transport/system-prompt.js', () => ({
  buildApiSystemPrompt: () => 'system prompt',
  buildCuckooApiSystemPrompt: () => 'cuckoo system prompt',
}));

// 标题生成会额外发一次 streamChat，默认在单测里禁用；需要验证时由用例注入 titleImpl。
vi.mock('../../src/api-transport/session-title.js', () => ({
  generateSessionTitle: (...args) => (h.titleImpl ? h.titleImpl(...args) : Promise.resolve('')),
  sanitizeSessionTitle: (s) => String(s == null ? '' : s).trim().slice(0, 12),
}));

vi.mock('../../src/api-transport/attachments.js', () => ({
  saveIncomingAttachments: async () => ({ success: true, stored: [] }),
  materializeMessages: async (messages, max) => (h.materializeImpl ? h.materializeImpl(messages, max) : messages),
}));

vi.mock('../../src/api-transport/session-store.js', () => ({
  loadApiSession: () => h.loadMessages,
  loadApiSessionSnapshot: () => (h.loadMessages.length
    ? { id: 's', title: h.snapTitle || 't', titleSource: h.snapTitleSource || 'default', createdAt: 1, updatedAt: 1, messages: h.loadMessages, toolMode: h.snapToolMode || h.toolMode }
    : null),
  getActiveApiSessionId: () => 's',
  deriveSessionTitle: () => 't',
  saveApiSession: (_profile, messages, opts) => { h.savedMessages = messages; h.savedOpts = opts || null; },
  clearApiSession: () => {},
  createApiSession: (_profile, opts) => { h.createdOpts = opts || null; return 's-new'; },
  setActiveApiSession: () => true,
  deleteApiSession: () => 's',
  listApiSessions: () => ({ activeSessionId: 's', sessions: [] }),
  getApiSessionProjectDir: () => null,
  setApiSessionProjectDir: () => true,
  updateApiSessionTitle: (_profile, sessionId, title, source) => {
    h.titleUpdates.push({ sessionId, title, source });
    return true;
  },
  pruneProfileAttachments: () => ({ removed: 0, bytes: 0 }),
}));

vi.mock('../../src/infra/process-tracker.js', () => ({
  abortWindowProcesses: () => {},
}));

vi.mock('../../src/tools/index.js', () => ({
  registry: { getDescriptions: () => [] },
  jsRunner: { abortAll: () => {} },
}));

function makeCtx() {
  h.sent = [];
  h.titleUpdates = [];
  h.titleArgs = null;
  return {
    profileId: 'p',
    win: { id: 1, isDestroyed: () => false },
    harnessView: {
      webContents: {
        isDestroyed: () => false,
        send: (_channel, payload) => h.sent.push(payload),
      },
    },
    sessionStore: { state: { selectedProjectDir: 'D:\\work' } },
  };
}

function toolCall(id, name) {
  return { id, type: 'function', function: { name, arguments: '{}' } };
}

test('finish_reason=length 时提示输出被截断，不再静默停止', async () => {
  const ctx = { ...makeCtx(), profileId: 'length-notice' };
  h.streamImpl = async () => ({ text: '半截回答', think: '', finishReason: 'length', toolCalls: [] });
  const { sendApiMessage } = await import('../../src/api-transport/runtime.js');
  const r = await sendApiMessage(ctx, '写一篇长文');
  assert.equal(r.success, true);
  const notice = h.sent.find((e) => e.type === 'notice');
  assert.ok(notice, '应发出截断提示');
  assert.match(notice.text, /输出达到上限/);
  assert.ok(h.sent.some((e) => e.type === 'assistant-done' && e.text === '半截回答'));
});

test('上下文超限裁剪时提示丢弃条数，不再静默', async () => {
  h.toolMode = 'native';
  h.autoCompact = false;
  h.loadMessages = [];
  for (let i = 0; i < 10; i++) {
    h.loadMessages.push({ role: 'user', content: '旧问题' + i + '：' + '旧'.repeat(6000) });
    h.loadMessages.push({ role: 'assistant', content: '旧回答' + i + '：' + '答'.repeat(6000) });
  }
  h.streamImpl = async () => ({ text: 'done', think: '', finishReason: 'stop', toolCalls: [] });
  const ctx = { ...makeCtx(), profileId: 'trim-notice' };
  const runtime = await import('../../src/api-transport/runtime.js');
  try {
    const r = await runtime.sendApiMessage(ctx, '继续当前任务');
    assert.equal(r.success, true);
    const notice = h.sent.find((e) => e.type === 'notice' && /已丢弃 \d+ 条较早消息/.test(e.text));
    assert.ok(notice, '裁剪必须给用户可见提示：' + JSON.stringify(h.sent.filter((e) => e.type === 'notice')));
  } finally {
    h.autoCompact = undefined;
    h.loadMessages = [];
    h.savedMessages = null;
  }
});

test('历史超过 500 条时从 user 边界裁剪，不产生孤儿工具消息', async () => {
  h.toolMode = 'native';
  h.autoCompact = false;
  h.loadMessages = [];
  for (let i = 0; i < 200; i++) {
    h.loadMessages.push({ role: 'user', content: '旧任务' + i });
    h.loadMessages.push({
      role: 'assistant',
      content: null,
      tool_calls: [toolCall('call-' + i, 'read_file')],
    });
    h.loadMessages.push({ role: 'tool', tool_call_id: 'call-' + i, content: 'ok' });
  }
  let requestMessages = null;
  h.streamImpl = async (args) => {
    // 测试里的 materializeMessages 是直通 mock，返回的是 st.messages 本体；
    // 响应后 runtime 会往 st.messages 追加 assistant，这里必须先快照，否则
    // 断言拿到的是“请求 + 回复”501 条，误判成裁剪失效。
    requestMessages = args.messages.slice();
    return { text: 'done', think: '', finishReason: 'stop', toolCalls: [] };
  };
  const ctx = { ...makeCtx(), profileId: 'trim-count' };
  const runtime = await import('../../src/api-transport/runtime.js');
  try {
    const r = await runtime.sendApiMessage(ctx, '继续当前任务');
    assert.equal(r.success, true);
    assert.ok(requestMessages, '应发出模型请求');
    assert.equal(requestMessages[0].role, 'system');
    assert.equal(requestMessages[1].role, 'user', '不能以 assistant/tool 开头');
    const notice = h.sent.find((e) => e.type === 'notice' && /500 条上限/.test(e.text));
    assert.ok(notice, '500 条上限裁剪也要给准确提示：' + JSON.stringify(h.sent.filter((e) => e.type === 'notice')));
    assert.ok(requestMessages.length <= 500, '条数上限应生效，实际 ' + requestMessages.length + ' roles=' + requestMessages.map((m) => m.role).join(','));
    // 每条 tool 都必须能找到前面的 assistant.tool_calls，否则网关会 400。
    const seenCalls = new Set();
    for (const m of requestMessages) {
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        for (const c of m.tool_calls) seenCalls.add(c.id);
      }
      if (m.role === 'tool') assert.ok(seenCalls.has(m.tool_call_id), 'tool 结果缺少对应 assistant');
    }
  } finally {
    h.autoCompact = undefined;
    h.loadMessages = [];
    h.savedMessages = null;
  }
});

test('停止/抢占时补齐缺失 tool 结果，下一轮历史不会出现孤儿 assistant.tool_calls', async () => {
  const ctx = makeCtx();
  let streamCalls = 0;
  let capturedSecond = null;
  h.executeImpl = async (_ctx, call) => {
    if (call.function.name === 'a') {
      const { stopApiSession } = await import('../../src/api-transport/runtime.js');
      stopApiSession(_ctx);
    }
    return { success: true, output: 'ok:' + call.function.name };
  };
  h.streamImpl = async (opts) => {
    streamCalls++;
    if (streamCalls === 1) {
      return {
        text: '',
        think: '',
        finishReason: 'tool_calls',
        toolCalls: [toolCall('call_a', 'a'), toolCall('call_b', 'b')],
      };
    }
    capturedSecond = opts.messages;
    return { text: 'done', think: '', finishReason: 'stop', toolCalls: [] };
  };

  const { sendApiMessage } = await import('../../src/api-transport/runtime.js');
  const first = await sendApiMessage(ctx, '第一轮');
  assert.equal(first.success, false);
  assert.equal(first.code, 'stopped');

  // 第一轮停止后用户再发一条：历史里 assistant 的每个 tool_call 都必须有 tool 结果
  const second = await sendApiMessage(ctx, '第二轮');
  assert.equal(second.success, true);
  assert.ok(Array.isArray(capturedSecond));
  const assistant = capturedSecond.find((m) => m.role === 'assistant' && m.tool_calls);
  assert.ok(assistant, '应保留 assistant(tool_calls)');
  const ids = assistant.tool_calls.map((c) => c.id);
  for (const id of ids) {
    assert.ok(capturedSecond.some((m) => m.role === 'tool' && m.tool_call_id === id), '缺少 tool 结果: ' + id);
  }
  assert.ok(h.sent.some((e) => e.type === 'retry-state' && e.state === 'cancelled'));
});

test('停止后立刻新建对话：旧 turn 不能把 tool 结果留进新历史', async () => {
  const ctx = makeCtx();
  let streamCalls = 0;
  let capturedSecond = null;
  h.executeImpl = async (_ctx, call) => {
    if (call.function.name === 'a') {
      const runtime = await import('../../src/api-transport/runtime.js');
      runtime.stopApiSession(_ctx);
      runtime.resetApiSession(_ctx);
    }
    return { success: true, output: 'old-tool-result' };
  };
  h.streamImpl = async (opts) => {
    streamCalls++;
    if (streamCalls === 1) {
      return {
        text: '',
        think: '',
        finishReason: 'tool_calls',
        toolCalls: [toolCall('call_old', 'a')],
      };
    }
    capturedSecond = opts.messages.slice();
    return { text: 'new', think: '', finishReason: 'stop', toolCalls: [] };
  };

  const runtime = await import('../../src/api-transport/runtime.js');
  const first = await runtime.sendApiMessage(ctx, '旧消息');
  assert.equal(first.success, false);
  assert.equal(first.code, 'stopped');

  const second = await runtime.sendApiMessage(ctx, '新消息');
  assert.equal(second.success, true);
  assert.deepEqual(
    capturedSecond.map((m) => m.role),
    ['system', 'user'],
    '旧 turn 的工具结果 / assistant 不能残留到新对话',
  );
  assert.ok(!capturedSecond.some((m) => m.role === 'tool' && m.tool_call_id === 'call_old'));
});

test('空消息直接返回 empty，不创建会话请求', async () => {
  const ctx = makeCtx();
  const { sendApiMessage } = await import('../../src/api-transport/runtime.js');
  const r = await sendApiMessage(ctx, '   ');
  assert.equal(r.success, false);
  assert.equal(r.code, 'empty');
  assert.equal(h.sent.length, 0);
});

test('上游 400 拒绝图片块时自动降级纯文本重试，不让整轮失败', async () => {
  const ctx = makeCtx();
  const { ApiRequestError } = await import('../../src/api-transport/client.js');
  let streamCalls = 0;
  const captured = [];
  h.materializeImpl = async (messages, max) => {
    if (max === 0) return messages;
    return messages.map((m) => (m.role === 'user'
      ? { ...m, content: [{ type: 'text', text: String(m.content) }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }
      : m));
  };
  h.streamImpl = async (opts) => {
    streamCalls++;
    captured.push(opts.messages);
    if (streamCalls === 1) throw new ApiRequestError('bad image part', 400, 'type=unknown');
    return { text: '文本降级成功', think: '', finishReason: 'stop', toolCalls: [] };
  };
  const { sendApiMessage } = await import('../../src/api-transport/runtime.js');
  const r = await sendApiMessage(ctx, '看图');
  assert.equal(r.success, true, JSON.stringify({ r, sent: h.sent }));
  assert.equal(r.text, '文本降级成功');
  assert.equal(streamCalls, 2);
  const second = captured[1];
  const user = second.find((m) => m.role === 'user');
  assert.equal(typeof user.content, 'string', '第二次请求必须退回纯文本 content');
  assert.ok(!JSON.stringify(second).includes('image_url'), '第二次请求不能带图片块');
  assert.ok(h.sent.some((e) => e.type === 'notice' && /纯文本重试/.test(e.text || '')), '应提示图片已降级');
});

test('图片 400 只影响当前模型；新对话后重新允许图片', async () => {
  const ctx = { ...makeCtx(), profileId: 'vision-scope' };
  const maxes = [];
  h.materializeImpl = async (messages, max) => {
    maxes.push(max);
    if (max === 0) return messages;
    return messages.map((m) => (m.role === 'user'
      ? { ...m, content: [{ type: 'text', text: String(m.content) }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }
      : m));
  };
  let streamCalls = 0;
  h.streamImpl = async () => {
    streamCalls++;
    if (streamCalls === 1) {
      const { ApiRequestError } = await import('../../src/api-transport/client.js');
      throw new ApiRequestError('bad image part', 400, 'invalid image');
    }
    return { text: 'ok', think: '', finishReason: 'stop', toolCalls: [] };
  };
  const runtime = await import('../../src/api-transport/runtime.js');
  const first = await runtime.sendApiMessage(ctx, '看图');
  assert.equal(first.success, true);
  const second = await runtime.sendApiMessage(ctx, '再看');
  assert.equal(second.success, true);
  runtime.resetApiSession(ctx);
  const third = await runtime.sendApiMessage(ctx, '新对话看图');
  assert.equal(third.success, true);
  assert.deepEqual(maxes, [8, 0, 0, 8], '同模型降级后不再发图；新对话/切模型应恢复');
});

test('getApiHistory 只回传用户/助手正文，供 API 重启恢复界面', async () => {
  h.loadMessages = [
    { role: 'system', content: '系统提示词不应出现在界面历史里' },
    { role: 'user', content: '第一句' },
    { role: 'assistant', content: [{ type: 'text', text: '第一答' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] },
    { role: 'assistant', content: null, tool_calls: [toolCall('c1', 'read')] },
    { role: 'tool', tool_call_id: 'c1', content: '工具结果不应出现在界面历史里' },
    { role: 'user', content: null, attachments: [{ name: 'a.png', mime: 'image/png', path: 'x', size: 1, kind: 'image' }] },
  ];
  const ctx = { ...makeCtx(), profileId: 'hist-only' };
  const { getApiHistory } = await import('../../src/api-transport/runtime.js');
  const r = getApiHistory(ctx);
  assert.equal(r.success, true);
  assert.deepEqual(r.items, [
    { t: 'user', text: '第一句' },
    { t: 'assistant', text: '第一答' },
    { t: 'user', text: '[附件 1 个]' },
  ]);
});

test('getApiHistory 回传 assistant.think，供会话重载后恢复思考块', async () => {
  h.loadMessages = [
    { role: 'user', content: '问题' },
    { role: 'assistant', content: '回答', think: '这是思考过程' },
  ];
  const ctx = { ...makeCtx(), profileId: 'hist-think' };
  const { getApiHistory } = await import('../../src/api-transport/runtime.js');
  const r = getApiHistory(ctx);
  assert.deepEqual(r.items, [
    { t: 'user', text: '问题' },
    { t: 'assistant', text: '回答', think: '这是思考过程' },
  ]);
});

test('隐藏技能/计划指令不进历史气泡：displayText 优先，content 仍完整发给模型', async () => {
  h.loadMessages = [];
  h.materializeImpl = null;
  const ctx = { ...makeCtx(), profileId: 'display-text' };
  let captured = null;
  h.streamImpl = async (opts) => {
    captured = opts.messages;
    return { text: '答', think: '', finishReason: 'stop', toolCalls: [] };
  };
  const runtime = await import('../../src/api-transport/runtime.js');
  const send = await runtime.sendApiMessage(ctx, '<skill>hidden</skill>\n真正问题', [], '真正问题');
  assert.equal(send.success, true);
  const user = captured.find((m) => m.role === 'user');
  assert.ok(String(user.content).includes('hidden'), '发送给模型的 content 保留隐藏指令');
  assert.equal(user.displayText, '真正问题', '本地消息保存展示文本');
  const hist = runtime.getApiHistory(ctx);
  const bubble = hist.items.find((it) => it.t === 'user');
  assert.equal(bubble.text, '真正问题', '界面历史只能看到展示文本');
  assert.ok(!bubble.text.includes('hidden'), '不能回显隐藏技能指令');
});

test('API 新对话继承当前项目目录并落盘到新会话', async () => {
  h.loadMessages = [];
  h.createdOpts = null;
  const ctx = { ...makeCtx(), profileId: 'new-session-project' };
  ctx.sessionStore.state.selectedProjectDir = 'D:\\work-a';
  const runtime = await import('../../src/api-transport/runtime.js');
  const r = await runtime.startNewApiSession(ctx);
  assert.equal(r.success, true);
  assert.equal(h.createdOpts.projectDir, 'D:\\work-a');
  assert.equal(ctx.sessionStore.state.selectedProjectDir, 'D:\\work-a');
  assert.ok(h.sent.some((e) => e.type === 'project-dir' && e.dir === 'D:\\work-a'));
});

test('API 编辑旧消息按“从后往前第 N 条 user”物理截断上下文，不是追加', async () => {
  h.loadMessages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: 'a2' },
    { role: 'user', content: 'q3' },
    { role: 'assistant', content: 'a3' },
  ];
  h.savedMessages = null;
  const ctx = { ...makeCtx(), profileId: 'truncate-api-context' };
  const runtime = await import('../../src/api-transport/runtime.js');
  const r = runtime.truncateApiHistory(ctx, 1);
  assert.equal(r.success, true);
  assert.equal(r.removed, 4);
  assert.deepEqual(h.savedMessages.map((m) => m.role + ':' + m.content), [
    'system:sys',
    'user:q1',
    'assistant:a1',
  ]);
  const hist = runtime.getApiHistory(ctx);
  assert.deepEqual(hist.items.map((m) => m.t + ':' + m.text), ['user:q1', 'assistant:a1']);
});

test('cuckoo-js 模式走独立循环，不调用 native streamChat', async () => {
  h.toolMode = 'cuckoo-js';
  h.snapToolMode = 'cuckoo-js';
  h.loadMessages = [];
  h.streamImpl = async () => { throw new Error('native streamChat 不应被调用'); };
  let called = null;
  h.cuckooImpl = async (input) => {
    called = input;
    input.state.turn = null;
    input.state.controller = null;
    return { success: true, text: 'cuckoo ok' };
  };
  const ctx = { ...makeCtx(), profileId: 'cuckoo-mode' };
  const runtime = await import('../../src/api-transport/runtime.js');
  const r = await runtime.sendApiMessage(ctx, 'hi');
  assert.equal(r.success, true);
  assert.equal(r.text, 'cuckoo ok');
  assert.ok(called, '必须进入 cuckoo-js 循环');
  assert.equal(called.runtime.toolMode, 'cuckoo-js');
  assert.equal(called.runtime.tools.length, 0, 'cuckoo-js 不能构建 native tools');
  assert.equal(called.state.projectDir, 'D:\\work');
  h.toolMode = 'native';
  h.snapToolMode = null;
});

test('cuckoo-js 标题请求带按会话固定的专用 conversation id', async () => {
  h.toolMode = 'cuckoo-js';
  h.snapToolMode = 'cuckoo-js';
  h.loadMessages = [];
  h.titleArgs = null;
  h.streamImpl = async () => { throw new Error('native streamChat 不应被调用'); };
  h.cuckooImpl = async (input) => {
    input.state.turn = null;
    input.state.controller = null;
    input.state.messages.push({ role: 'assistant', content: 'cuckoo ok' });
    return { success: true, text: 'cuckoo ok' };
  };
  h.titleImpl = async (args) => { h.titleArgs = args; return ''; };
  const ctx = { ...makeCtx(), profileId: 'cuckoo-title-id' };
  const runtime = await import('../../src/api-transport/runtime.js');
  const r = await runtime.sendApiMessage(ctx, 'hi');
  assert.equal(r.success, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(h.titleArgs, '应发起标题请求');
  assert.match(h.titleArgs.conversationId, /^cuckoo-js:.+:title$/, '标题会话 id 必须按 API 会话固定');
  h.toolMode = 'native';
  h.snapToolMode = null;
  h.titleImpl = null;
});

test('cuckoo-js 的 internal 工具消息不出现在恢复后的 UI 历史', async () => {  h.toolMode = 'cuckoo-js';
  h.snapToolMode = 'cuckoo-js';
  h.loadMessages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '真实问题' },
    { role: 'assistant', content: '```cuckoo\nawait bash("dir")\n```', internal: true, displayText: '' },
    { role: 'user', content: '工具结果', internal: true },
    { role: 'assistant', content: '最终回答', displayText: '最终回答' },
  ];
  const ctx = { ...makeCtx(), profileId: 'cuckoo-history' };
  const runtime = await import('../../src/api-transport/runtime.js');
  const hist = runtime.getApiHistory(ctx);
  assert.deepEqual(hist.items, [
    { t: 'user', text: '真实问题' },
    { t: 'assistant', text: '最终回答' },
  ]);
  h.toolMode = 'native';
  h.snapToolMode = null;
});

test('空会话跟随当前模式，不误报 mode_mismatch', async () => {
  h.toolMode = 'cuckoo-js';
  h.snapToolMode = 'native';
  h.loadMessages = [{ role: 'system', content: 'sys' }];
  h.streamImpl = async () => { throw new Error('应走 cuckoo 分支'); };
  h.cuckooImpl = async (input) => {
    input.state.turn = null;
    input.state.controller = null;
    return { success: true, text: 'ok' };
  };
  const ctx = { ...makeCtx(), profileId: 'empty-mode-adopt' };
  const runtime = await import('../../src/api-transport/runtime.js');
  const r = await runtime.sendApiMessage(ctx, 'hi');
  assert.equal(r.success, true);
  h.toolMode = 'native';
  h.snapToolMode = null;
});

test('旧会话工具模式与当前设置不一致时拒绝发送，避免污染历史', async () => {
  h.toolMode = 'native';
  h.snapToolMode = 'cuckoo-js';
  h.loadMessages = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'q' }];
  h.streamImpl = async () => { throw new Error('模式不一致时不应请求上游'); };
  const ctx = { ...makeCtx(), profileId: 'mode-mismatch' };
  const runtime = await import('../../src/api-transport/runtime.js');
  const r = await runtime.sendApiMessage(ctx, 'hi');
  assert.equal(r.success, false);
  assert.equal(r.code, 'mode_mismatch');
  h.snapToolMode = null;
});

test('API 截断到不存在的消息返回失败，不写盘', async () => {
  h.loadMessages = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'q1' }];
  h.savedMessages = null;
  const ctx = { ...makeCtx(), profileId: 'truncate-api-missing' };
  const runtime = await import('../../src/api-transport/runtime.js');
  const r = runtime.truncateApiHistory(ctx, 9);
  assert.equal(r.success, false);
  assert.equal(h.savedMessages, null);
});

test('接近上下文上限时先用当前模型摘要旧轮次，再发主请求', async () => {
  h.toolMode = 'native';
  h.loadMessages = [];
  for (let i = 0; i < 8; i++) {
    h.loadMessages.push({ role: 'user', content: '旧问题' + i + '：' + '旧'.repeat(6000) });
    h.loadMessages.push({ role: 'assistant', content: '旧回答' + i + '：' + '答'.repeat(6000) });
  }
  h.savedMessages = null;
  let summaryRequest = null;
  let finalRequest = null;
  let streamCalls = 0;
  h.streamImpl = async (opts) => {
    streamCalls++;
    if (String(opts.messages[0] && opts.messages[0].content).includes('上下文压缩器')) {
      summaryRequest = opts;
      return {
        text: '目标：继续测试自动压缩。已完成：旧对话已整理，保留了关键文件 a.ts 和命令 npm test。关键决策：先摘要再请求。未完成：继续实现。下一步：继续实现并验证。',
        think: '',
        finishReason: 'stop',
        toolCalls: [],
      };
    }
    finalRequest = opts;
    return { text: 'done', think: '', finishReason: 'stop', toolCalls: [] };
  };
  const ctx = { ...makeCtx(), profileId: 'auto-compact-runtime' };
  const runtime = await import('../../src/api-transport/runtime.js');
  const r = await runtime.sendApiMessage(ctx, '继续当前任务');
  assert.equal(r.success, true);
  assert.equal(streamCalls, 2, '应先摘要一次，再正常请求一次');
  assert.equal(summaryRequest.tools, undefined, '摘要请求不能带工具');
  assert.equal(summaryRequest.maxOutputTokens, 16000);
  assert.ok(h.sent.some((e) => e.type === 'notice' && /已自动压缩/.test(e.text)));
  const summary = h.savedMessages.find((m) => m.role === 'system' && m.compaction === 'summary');
  assert.ok(summary, '压缩后的历史必须包含 summary system');
  assert.match(summary.content, /【较早对话的压缩摘要】/);
  // 需求 140：最近至少 6 轮保留原文（旧实现只留 5 轮，已修正）
  const keptUsers = h.savedMessages.filter((m) => m.role === 'user').length;
  assert.ok(keptUsers >= 6, `最近轮次应保留原文 >= 6 轮，实际 ${keptUsers}`);
  const systems = finalRequest.messages.filter((m) => m.role === 'system');
  assert.equal(systems.length, 1, '请求前摘要要合并进首条 system');
  assert.match(systems[0].content, /【较早对话的压缩摘要】/);
  h.loadMessages = [];
  h.savedMessages = null;
});

test('摘要请求期间用户点停止：拿到结果也不得落盘（防静默改历史）', async () => {
  h.toolMode = 'native';
  h.loadMessages = [];
  for (let i = 0; i < 8; i++) {
    h.loadMessages.push({ role: 'user', content: '旧问题' + i + '：' + '旧'.repeat(6000) });
    h.loadMessages.push({ role: 'assistant', content: '旧回答' + i + '：' + '答'.repeat(6000) });
  }
  h.savedMessages = null;
  const before = h.loadMessages.map((m) => m.content).join('|');
  const ctx = { ...makeCtx(), profileId: 'compact-aborted' };
  const runtime = await import('../../src/api-transport/runtime.js');

  let releaseSummary = null;
  h.streamImpl = async (opts) => {
    if (String(opts.messages[0] && opts.messages[0].content).includes('上下文压缩器')) {
      // 模拟真实竞态：摘要请求已拿到结果，但用户在返回前点了停止。
      // client.ts 在 finish_reason 后会主动 cancel reader，因此是「正常返回」而非抛 AbortError。
      await new Promise((resolve) => { releaseSummary = resolve; });
      return {
        text: '这段摘要不应该被写进历史。' + '摘要正文'.repeat(200),
        think: '',
        finishReason: 'stop',
        toolCalls: [],
      };
    }
    return { text: 'done', think: '', finishReason: 'stop', toolCalls: [] };
  };

  const pending = runtime.sendApiMessage(ctx, '继续当前任务');
  while (!releaseSummary) await new Promise((r) => setTimeout(r, 5));
  runtime.stopApiSession(ctx);
  releaseSummary();

  const r = await pending;
  assert.equal(r.success, false);
  assert.equal(r.code, 'stopped');
  const leaked = h.savedMessages && h.savedMessages.find((m) => m.role === 'system' && m.compaction === 'summary');
  assert.ok(!leaked, '停止后不得把摘要写进历史');
  if (h.savedMessages) {
    // finally 会补缺失的 tool 结果属正常；这里只关心原对话没有被摘要改写/丢弃
    const joined = h.savedMessages.map((m) => m.content).join('|');
    assert.ok(joined.includes('旧问题7：'), '停止后原始对话必须原样保留，不能被摘要替换');
    assert.ok(!joined.includes('这段摘要不应该被写进历史'), '摘要正文不得落盘');
  }
  h.loadMessages = [];
  h.savedMessages = null;
});

test('摘要模型失败时用本地抽取摘要兜底，不直接丢旧轮次', async () => {
  h.toolMode = 'native';
  h.loadMessages = [];
  for (let i = 0; i < 8; i++) {
    h.loadMessages.push({ role: 'user', content: '旧问题' + i + '：修改 D:\\work\\src\\runtime.ts，' + '旧'.repeat(6000) });
    h.loadMessages.push({ role: 'assistant', content: '旧回答' + i + '：执行 npm run typecheck，' + '答'.repeat(6000) });
  }
  let streamCalls = 0;
  h.streamImpl = async () => {
    streamCalls++;
    if (streamCalls === 1) throw new Error('模型无正文');
    return { text: 'done', think: '', finishReason: 'stop', toolCalls: [] };
  };
  const ctx = { ...makeCtx(), profileId: 'auto-compact-fallback' };
  const runtime = await import('../../src/api-transport/runtime.js');
  const r = await runtime.sendApiMessage(ctx, '继续当前任务');
  assert.equal(r.success, true);
  assert.equal(streamCalls, 2, '摘要失败后仍要发主请求');
  assert.ok(h.sent.some((e) => e.type === 'notice' && /本地抽取摘要/.test(e.text)));
  const summary = h.savedMessages.find((m) => m.role === 'system' && m.compaction === 'summary');
  assert.ok(summary);
  assert.match(summary.content, /本地抽取摘要/);
  assert.match(summary.content, /runtime\.ts/);
  assert.match(summary.content, /npm run typecheck/);
  h.loadMessages = [];
  h.savedMessages = null;
});

test('首轮完成后异步生成模型总结标题，并推 api-session-title 给界面', async () => {
  h.toolMode = 'native';
  h.autoCompact = false;
  h.loadMessages = [];
  h.streamImpl = async () => ({ text: '已经修好了', think: '', finishReason: 'stop', toolCalls: [] });
  h.titleImpl = async (args) => {
    h.titleArgs = args;
    return '子代理卡片修复';
  };
  const ctx = { ...makeCtx(), profileId: 'auto-title' };
  const runtime = await import('../../src/api-transport/runtime.js');
  try {
    const r = await runtime.sendApiMessage(ctx, '子代理完成后点不开');
    assert.equal(r.success, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(h.titleArgs, '应发起标题请求');
    assert.equal(h.titleArgs.firstUser, '子代理完成后点不开');
    assert.equal(h.titleArgs.assistant, '已经修好了');
    assert.equal(h.titleArgs.conversationId, undefined, 'native 模式标题请求不应带网关会话 id');
    const evt = h.sent.find((e) => e.type === 'api-session-title');
    assert.ok(evt, '应推送标题事件：' + JSON.stringify(h.sent.filter((e) => e.type === 'api-session-title')));
    assert.equal(evt.title, '子代理卡片修复');
    assert.equal(h.titleUpdates.at(-1).source, 'auto');
    assert.equal(h.titleUpdates.at(-1).title, '子代理卡片修复');
  } finally {
    h.titleImpl = null;
  }
});

test('nameConversation 在 API 模式直写会话标题并锁定 manual，自动标题不再覆盖', async () => {
  h.toolMode = 'native';
  h.autoCompact = false;
  h.loadMessages = [];
  let calls = 0;
  h.streamImpl = async () => {
    calls++;
    if (calls === 1) {
      return {
        text: '', think: '', finishReason: 'tool_calls',
        toolCalls: [{ id: 'c-title', type: 'function', function: { name: 'nameConversation', arguments: '{"title":"子代理卡片修复"}' } }],
      };
    }
    return { text: '收到', think: '', finishReason: 'stop', toolCalls: [] };
  };
  h.executeImpl = async () => { throw new Error('nameConversation 不应走注册表'); };
  h.titleImpl = async () => { throw new Error('manual 标题不应触发自动总结'); };
  const ctx = { ...makeCtx(), profileId: 'manual-title' };
  const runtime = await import('../../src/api-transport/runtime.js');
  try {
    const r = await runtime.sendApiMessage(ctx, '帮我改标题');
    assert.equal(r.success, true);
    const updates = h.titleUpdates.filter((u) => u.source === 'manual');
    assert.equal(updates.length, 1);
    assert.equal(updates[0].title, '子代理卡片修复');
    const toolMsg = h.savedMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'c-title');
    assert.ok(toolMsg, '应回填 nameConversation 的工具结果');
    assert.match(String(toolMsg.content), /已设置会话标题/);
    assert.equal(h.savedOpts.titleSource, 'manual');
  } finally {
    h.titleImpl = null;
  }
});

test('长任务在首个 assistant 文本出现时就提前生成标题，不等整轮工具跑完', async () => {
  h.toolMode = 'native';
  h.autoCompact = false;
  h.loadMessages = [];
  let calls = 0;
  const titleCalls = [];
  h.titleImpl = async (args) => {
    titleCalls.push({ firstUser: args.firstUser, assistant: args.assistant, atRound: calls });
    return '提前标题';
  };
  h.streamImpl = async () => {
    calls++;
    if (calls === 1) {
      // 第 1 轮：说一句话，然后调用工具 → 这时就应该触发 early 标题
      return {
        text: '我先看看目录结构', think: '', finishReason: 'tool_calls',
        toolCalls: [toolCall('c-early', 'bash')],
      };
    }
    return { text: '全部做完', think: '', finishReason: 'stop', toolCalls: [] };
  };
  h.executeImpl = async () => ({ success: true, output: 'ok' });
  const ctx = { ...makeCtx(), profileId: 'early-title' };
  const runtime = await import('../../src/api-transport/runtime.js');
  try {
    const r = await runtime.sendApiMessage(ctx, '把整个项目重构一遍并跑完全部测试');
    assert.equal(r.success, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(titleCalls.length >= 1, '应在工具轮期间就发起标题请求');
    // 第一次请求必须发生在第 1 轮（工具还没跑完），而不是最终轮之后
    assert.equal(titleCalls[0].assistant, '我先看看目录结构', '早触发应使用首个 assistant 文本');
    const titleEvt = h.sent.find((e) => e.type === 'api-session-title');
    assert.ok(titleEvt, '应推送标题事件');
    assert.equal(titleEvt.title, '提前标题');
  } finally {
    h.titleImpl = null;
    h.executeImpl = null;
  }
});

test('已生成过自动标题的会话继续对话时，不再重复请求标题', async () => {
  h.toolMode = 'native';
  h.autoCompact = false;
  // 模拟一个已有历史、且标题来源已是 auto 的会话快照
  h.loadMessages = [
    { role: 'user', content: '之前那个问题' },
    { role: 'assistant', content: '之前的回答' },
  ];
  h.snapTitle = '已有的自动标题';
  h.snapTitleSource = 'auto';
  let titleCalled = 0;
  h.titleImpl = async () => { titleCalled++; return '不该重新生成'; };
  h.streamImpl = async () => ({ text: '继续回答', think: '', finishReason: 'stop', toolCalls: [] });
  const ctx = { ...makeCtx(), profileId: 'no-repeat-title' };
  const runtime = await import('../../src/api-transport/runtime.js');
  try {
    const r = await runtime.sendApiMessage(ctx, '继续追问第二个问题');
    assert.equal(r.success, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(titleCalled, 0, 'auto 标题的会话不该重复生成标题');
    assert.equal(h.titleUpdates.filter((u) => u.source === 'auto').length, 0);
  } finally {
    h.titleImpl = null;
    h.loadMessages = [];
    h.snapTitle = null;
    h.snapTitleSource = null;
  }
});

test('标题请求失败后，整轮收尾的 final 触发仍能重试一次', async () => {
  h.toolMode = 'native';
  h.autoCompact = false;
  h.loadMessages = [];
  let calls = 0;
  let titleAttempts = 0;
  h.titleImpl = async () => {
    titleAttempts++;
    // 第一次（early）失败，第二次（final）成功
    if (titleAttempts === 1) throw new Error('标题请求失败');
    return '重试后的标题';
  };
  h.streamImpl = async () => {
    calls++;
    if (calls === 1) {
      return {
        text: '先看一下结构', think: '', finishReason: 'tool_calls',
        toolCalls: [toolCall('c-retry', 'bash')],
      };
    }
    return { text: '全部完成', think: '', finishReason: 'stop', toolCalls: [] };
  };
  h.executeImpl = async () => ({ success: true, output: 'ok' });
  const ctx = { ...makeCtx(), profileId: 'retry-title' };
  const runtime = await import('../../src/api-transport/runtime.js');
  try {
    const r = await runtime.sendApiMessage(ctx, '帮我梳理整个项目的依赖关系并给出结论');
    assert.equal(r.success, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(titleAttempts, 2, 'early 失败后 final 应重试一次');
    assert.equal(h.titleUpdates.at(-1).title, '重试后的标题');
  } finally {
    h.titleImpl = null;
    h.executeImpl = null;
  }
});

test('final 阶段标题请求失败后，下一轮对话仍能重试标题', async () => {
  h.toolMode = 'native';
  h.autoCompact = false;
  h.loadMessages = [];
  let attempts = 0;
  h.titleImpl = async () => {
    attempts++;
    if (attempts === 1) throw new Error('final 标题失败');
    return '第二轮才成功';
  };
  h.streamImpl = async () => ({ text: '回答', think: '', finishReason: 'stop', toolCalls: [] });
  const ctx = { ...makeCtx(), profileId: 'final-retry-title' };
  const runtime = await import('../../src/api-transport/runtime.js');
  try {
    // 第 1 轮：无工具 → final 触发 → 失败
    await runtime.sendApiMessage(ctx, '第一个需要总结标题的长问题');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(attempts, 1);
    assert.equal(h.titleUpdates.filter((u) => u.source === 'auto').length, 0, '失败不应写入标题');
    // 第 2 轮：stage 已回退，应能重试
    await runtime.sendApiMessage(ctx, '第二个问题，继续追问');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(attempts, 2, 'final 失败后下一轮应能重试');
    assert.equal(h.titleUpdates.at(-1).title, '第二轮才成功');
  } finally {
    h.titleImpl = null;
  }
});

test('early 成功后，整轮收尾仍会用完整问答校正一次标题', async () => {
  h.toolMode = 'native';
  h.autoCompact = false;
  h.loadMessages = [];
  let calls = 0;
  const titleInputs = [];
  h.titleImpl = async (args) => {
    titleInputs.push(args.assistant);
    return titleInputs.length === 1 ? '早期标题' : '校正后标题';
  };
  h.streamImpl = async () => {
    calls++;
    if (calls === 1) {
      return {
        text: '我先看下结构', think: '', finishReason: 'tool_calls',
        toolCalls: [toolCall('c-corr', 'bash')],
      };
    }
    return { text: '整轮最终结论', think: '', finishReason: 'stop', toolCalls: [] };
  };
  h.executeImpl = async () => ({ success: true, output: 'ok' });
  const ctx = { ...makeCtx(), profileId: 'correct-title' };
  const runtime = await import('../../src/api-transport/runtime.js');
  try {
    const r = await runtime.sendApiMessage(ctx, '帮我完整梳理并改造这个模块的所有问题');
    assert.equal(r.success, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(titleInputs.length, 2, 'early + final 应各请求一次：' + JSON.stringify(titleInputs));
    assert.equal(titleInputs[0], '我先看下结构', 'early 用首个中间文本');
    assert.equal(titleInputs[1], '整轮最终结论', 'final 用完整首轮的最终回复校正');
    assert.equal(h.titleUpdates.at(-1).title, '校正后标题');
  } finally {
    h.titleImpl = null;
    h.executeImpl = null;
  }
});

test('早/晚两段标题请求乱序返回时，只有最新一次能写回', async () => {
  h.toolMode = 'native';
  h.autoCompact = false;
  h.loadMessages = [];
  let calls = 0;
  let resolveEarly;
  const earlyPromise = new Promise((resolve) => { resolveEarly = resolve; });
  h.titleImpl = async (args) => {
    // 第一次（early）挂起，第二次（final）立即返回
    if (args.assistant === '先看一下') return earlyPromise;
    return '最终标题';
  };
  h.streamImpl = async () => {
    calls++;
    if (calls === 1) {
      return {
        text: '先看一下', think: '', finishReason: 'tool_calls',
        toolCalls: [toolCall('c-order', 'bash')],
      };
    }
    return { text: '收尾完成说明', think: '', finishReason: 'stop', toolCalls: [] };
  };
  h.executeImpl = async () => ({ success: true, output: 'ok' });
  const ctx = { ...makeCtx(), profileId: 'order-title' };
  const runtime = await import('../../src/api-transport/runtime.js');
  try {
    const r = await runtime.sendApiMessage(ctx, '帮我完整梳理所有模块的依赖并输出报告');
    assert.equal(r.success, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // final 先回写
    assert.equal(h.titleUpdates.at(-1).title, '最终标题');
    const countBefore = h.titleUpdates.length;
    // early 迟到：不得覆盖 final
    resolveEarly('过期的早标题');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.titleUpdates.length, countBefore, '迟到的 early 结果不应再写标题');
    assert.equal(h.titleUpdates.at(-1).title, '最终标题');
  } finally {
    h.titleImpl = null;
    h.executeImpl = null;
  }
});
