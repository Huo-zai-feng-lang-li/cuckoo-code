'use strict';
/**
 * API 连接配置的多窗口隔离。
 *
 * 背景：不同窗口可能接不同厂商/Key/模型，甚至同一 Key 下上下文窗口也不同。
 * 配置必须按 profile（窗口）隔离；旧版全局 apiTransport 继续作为默认值。
 */
import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let tmp;
let ui;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-api-prefs-'));
  process.env.CUCKOO_HOME = tmp;
  ui = await import('../../src/app/ui-prefs.js');
});

afterEach(() => {
  delete process.env.CUCKOO_HOME;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

test('未配置过的窗口继承旧版全局配置（兼容老用户）', () => {
  ui.writePrefs({ apiTransport: { baseUrl: 'http://global/v1', model: 'global-model', maxToolRounds: 12 } });
  const prefs = ui.readPrefs();
  const conn = ui.getApiConnection(prefs, 'win-a');
  assert.equal(conn.baseUrl, 'http://global/v1');
  assert.equal(conn.model, 'global-model');
  assert.equal(conn.maxToolRounds, 12);
});

test('每个窗口可以独立配置 Base URL / Key / 模型 / 上下文窗口', () => {
  ui.writePrefs({ apiTransport: { baseUrl: 'http://global/v1', model: 'global-model' } });
  ui.setApiConnection('win-a', {
    baseUrl: 'http://a/v1', apiKey: 'key-a', model: 'model-a', contextWindow: 524288, maxToolRounds: 120,
  });
  ui.setApiConnection('win-b', {
    baseUrl: 'http://b/v1', apiKey: 'key-b', model: 'model-b', contextWindow: 131072, maxToolRounds: 32,
  });

  const prefs = ui.readPrefs();
  assert.equal(ui.getApiConnection(prefs, 'win-a').baseUrl, 'http://a/v1');
  assert.equal(ui.getApiConnection(prefs, 'win-a').apiKey, 'key-a');
  assert.equal(ui.getApiConnection(prefs, 'win-a').contextWindow, 524288);
  assert.equal(ui.getApiConnection(prefs, 'win-b').model, 'model-b');
  assert.equal(ui.getApiConnection(prefs, 'win-b').apiKey, 'key-b');
  // 新窗口继承“上次保存的连接”，不再是全局默认；但绝不能串 Key
  const other = ui.getApiConnection(prefs, 'win-c');
  assert.equal(other.baseUrl, 'http://b/v1');
  assert.equal(other.model, 'model-b');
  assert.equal(other.apiKey, '');
});

test('新窗口继承上次连接的非敏感字段，不继承 Key / 显示名 / 窗口指令', () => {
  ui.setApiConnection('win-a', {
    baseUrl: 'http://a/v1',
    apiKey: 'secret-a',
    model: 'model-a',
    contextWindow: 960000,
    maxOutputTokens: 64000,
    label: 'DeepAI DS',
    systemPrompt: '只在当前窗口用',
  });
  const conn = ui.getApiConnection(ui.readPrefs(), 'win-b');
  assert.equal(conn.baseUrl, 'http://a/v1');
  assert.equal(conn.contextWindow, 960000);
  assert.equal(conn.maxOutputTokens, 64000);
  assert.equal(conn.apiKey, '');
  assert.equal(conn.label, '');
  assert.equal(conn.systemPrompt, '');
  // 落盘也不留 Key
  const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'ui-prefs.json'), 'utf8'));
  assert.equal(raw.apiTransport.lastUsed.apiKey, '');
});

test('升级后没有 lastUsed 时，用最后一个 profile 兜底继承', () => {
  ui.writePrefs({
    apiTransport: {
      byProfile: {
        a: { baseUrl: 'http://a/v1', model: 'model-a', contextWindow: 111111, apiKey: 'key-a' },
        b: { baseUrl: 'http://b/v1', model: 'model-b', contextWindow: 222222, apiKey: 'key-b' },
      },
    },
  });
  const conn = ui.getApiConnection(ui.readPrefs(), 'win-new');
  assert.equal(conn.baseUrl, 'http://b/v1');
  assert.equal(conn.model, 'model-b');
  assert.equal(conn.contextWindow, 222222);
  assert.equal(conn.apiKey, '');
});

test('默认上下文 960000、最大输出 64000', () => {
  const conn = ui.getApiConnection(ui.readPrefs(), 'win-new');
  assert.equal(conn.contextWindow, 960000);
  assert.equal(conn.maxOutputTokens, 64000);
});

test('默认工具轮数 150', () => {
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-new').maxToolRounds, 150);
});

test('自动压缩默认开启，可关闭并持久化', () => {
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-new').autoCompact, true);
  ui.setApiConnection('win-a', { autoCompact: false });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').autoCompact, false);
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-b').autoCompact, false, '新窗口继承上次连接');
});

test('工具轮数上限放宽到 500，超出钳制', () => {
  ui.setApiConnection('win-a', { maxToolRounds: 9999 });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').maxToolRounds, 500);
  ui.setApiConnection('win-a', { maxToolRounds: 0 });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').maxToolRounds, 1);
});

test('最大输出支持到 64K，低于下限与超过上限都钳制', () => {
  ui.setApiConnection('win-a', { maxOutputTokens: 64000 });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').maxOutputTokens, 64000);
  ui.setApiConnection('win-a', { maxOutputTokens: 128000 });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').maxOutputTokens, 64000);
  ui.setApiConnection('win-a', { maxOutputTokens: 100 });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').maxOutputTokens, 256);
});

test('未显式关闭时默认启用图片输入', () => {
  const conn = ui.getApiConnection(ui.readPrefs(), 'win-new');
  assert.equal(conn.vision, true);
  ui.setApiConnection('win-new', { vision: false });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-new').vision, false);
});

test('工具模式默认 native，cuckoo-js 按窗口独立保存', () => {
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-new').toolMode, 'native');
  ui.setApiConnection('win-a', { toolMode: 'cuckoo-js' });
  ui.setApiConnection('win-b', { toolMode: 'native' });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').toolMode, 'cuckoo-js');
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-b').toolMode, 'native');
  // 非法值必须回落 native，不能误开实验分支
  ui.setApiConnection('win-a', { toolMode: 'garbage' });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').toolMode, 'native');
});

test('推理档位支持 xhigh / max，非法值回退 auto', () => {
  ui.setApiConnection('win-a', { reasoningEffort: 'xhigh' });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').reasoningEffort, 'xhigh');
  // 大小写不敏感，落盘统一小写（请求体原样下发）
  ui.setApiConnection('win-a', { reasoningEffort: 'MAX' });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').reasoningEffort, 'max');
  ui.setApiConnection('win-a', { reasoningEffort: 'ultra' });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').reasoningEffort, 'auto');
  ui.setApiConnection('win-a', { reasoningEffort: 'auto' });
  assert.equal(ui.getApiConnection(ui.readPrefs(), 'win-a').reasoningEffort, 'auto');
});

test('渲染进程只能看到 Key 已配置标记，拿不到明文', () => {
  ui.setApiConnection('win-a', { apiKey: 'secret-a' });
  const safe = ui.redactPrefsForRenderer(ui.readPrefs());
  assert.equal(safe.apiTransport.apiKey, '');
  assert.equal(safe.apiTransport.byProfile['win-a'].apiKey, '');
  assert.equal(safe.apiTransport.byProfile['win-a'].hasApiKey, true);
  assert.equal(safe.apiTransport.lastUsed.apiKey, '');
  assert.notEqual(JSON.stringify(safe), JSON.stringify(ui.readPrefs()));
});

test('更新部分字段不会清掉已保存的 Key', () => {
  ui.setApiConnection('win-a', { apiKey: 'secret-a', model: 'm1' });
  ui.setApiConnection('win-a', { model: 'm2' });
  const conn = ui.getApiConnection(ui.readPrefs(), 'win-a');
  assert.equal(conn.apiKey, 'secret-a');
  assert.equal(conn.model, 'm2');
});
