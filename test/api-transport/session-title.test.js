'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import {
  buildSessionTitleMessages,
  generateSessionTitle,
  sanitizeSessionTitle,
} from '../../src/api-transport/session-title.js';

test('sanitizeSessionTitle：去引号、标点、换行和「标题：」前缀', () => {
  assert.equal(sanitizeSessionTitle('“子代理卡片修复。”'), '子代理卡片修复');
  assert.equal(sanitizeSessionTitle('标题：端口占用排查'), '端口占用排查');
  assert.equal(sanitizeSessionTitle('```\n修复 API 标题\n```'), '修复 API 标题');
  assert.equal(sanitizeSessionTitle('第一行标题\n第二行解释'), '第一行标题');
  assert.equal(sanitizeSessionTitle('《会话标题》'), '会话标题');
  assert.equal(sanitizeSessionTitle('**会话标题**'), '会话标题');
  assert.equal(sanitizeSessionTitle('   '), '');
  assert.equal(sanitizeSessionTitle(null), '');
});

test('sanitizeSessionTitle：超长按字符截断（中文按字，不按 UTF-16）', () => {
  const raw = '一'.repeat(40);
  assert.equal(Array.from(sanitizeSessionTitle(raw)).length, 12);
});

test('buildSessionTitleMessages：system + user，首轮裁剪到上限', () => {
  const messages = buildSessionTitleMessages('问'.repeat(900), '答'.repeat(1200));
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /不超过 12 个汉字/);
  assert.equal(messages[1].role, 'user');
  assert.ok(messages[1].content.startsWith('用户：'));
  assert.ok(messages[1].content.length < 1400, '长文本必须裁剪');
  assert.match(messages[1].content, /…/);
});

test('generateSessionTitle：走小请求、不带工具，返回清洗后的标题', async () => {
  let captured = null;
  const title = await generateSessionTitle({
    config: { baseUrl: 'http://x', apiKey: '', model: 'm' },
    firstUser: '子代理完成后点不开',
    assistant: '动态卡没有结果区',
    streamImpl: async (opts) => {
      captured = opts;
      return { text: '「子代理卡片修复」', think: '', finishReason: 'stop', toolCalls: [] };
    },
  });
  assert.equal(title, '子代理卡片修复');
  assert.equal(captured.tools, undefined, '标题请求不能带工具');
  assert.equal(captured.maxOutputTokens, 512);
  assert.equal(captured.usageReporting, 'off');
  assert.equal(captured.maxRetries, 0);
  assert.ok(captured.signal, '必须有超时中断信号');
});

test('generateSessionTitle：cuckoo-js 标题请求复用专用 conversation id', async () => {
  let captured = null;
  await generateSessionTitle({
    config: { baseUrl: 'http://x', apiKey: '', model: 'm' },
    firstUser: '问题',
    assistant: '回答',
    conversationId: 'cuckoo-js:s1:title',
    streamImpl: async (opts) => {
      captured = opts;
      return { text: '标题', think: '', finishReason: 'stop', toolCalls: [] };
    },
  });
  assert.equal(captured.conversationId, 'cuckoo-js:s1:title');
});

test('generateSessionTitle：失败/空标题静默返回空串，不抛出', async () => {
  assert.equal(await generateSessionTitle({
    config: {}, firstUser: '', assistant: 'x',
    streamImpl: async () => { throw new Error('should not call'); },
  }), '');
  assert.equal(await generateSessionTitle({
    config: {}, firstUser: '问题', assistant: '回答',
    streamImpl: async () => { throw new Error('boom'); },
  }), '');
  assert.equal(await generateSessionTitle({
    config: {}, firstUser: '问题', assistant: '回答',
    streamImpl: async () => ({ text: '   ', think: '', finishReason: 'stop', toolCalls: [] }),
  }), '');
});
