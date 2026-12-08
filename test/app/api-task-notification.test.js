'use strict';
/**
 * 需求 141：API 模式任务结束补完成通知。
 *
 * 背景：DeepSeek 网页模式任务完成会弹「AI 任务已完成」浮窗 + 任务栏闪烁
 * （bridge 拦截 → IPC show-ai-notification → notifyAiTaskDone）。
 * API 模式（api-transport）此前只发页面内事件，从不触发系统通知，
 * 用户切走窗口跑长任务收不到任何提醒。
 *
 * 这里钉住三条不变式：
 *   1) 通知逻辑抽成单一函数 notifyAiTaskDone，网页模式 IPC 与 API 模式共用（防行为漂移）
 *   2) API 模式成功结束后确实调用它，并带上 AI 回复摘要
 *   3) 用户主动停止 / 失败不通知（避免切窗口时被噪声打扰）
 */
import { test } from 'vitest';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const RENDERER = read('src/app/ipc/renderer.ts');
const HARNESS_IPC = read('src/app/ipc/harness.ts');

/** 取某段源码的正文（从标记处向后截断） */
function bodyFrom(src, marker, len = 2400) {
  const i = src.indexOf(marker);
  assert.ok(i >= 0, '未找到标记：' + marker);
  return src.slice(i, i + len);
}

test('通知逻辑抽为单一函数 notifyAiTaskDone 并导出', () => {
  assert.ok(/function notifyAiTaskDone\s*\(/.test(RENDERER), '应有 notifyAiTaskDone 函数');
  assert.ok(/export\s*\{[^}]*notifyAiTaskDone[^}]*\}/.test(RENDERER), 'notifyAiTaskDone 必须导出，供 API 模式复用');
});

test('网页模式 IPC 委托给同一函数（不重复实现，行为不漂移）', () => {
  const body = bodyFrom(RENDERER, "ipcMain.handle('show-ai-notification'");
  assert.ok(body.includes('notifyAiTaskDone('), 'show-ai-notification 应委托 notifyAiTaskDone');
});

test('notifyAiTaskDone 保留原有三条保护：子代理不弹、已聚焦不弹、闪烁后复位', () => {
  const body = bodyFrom(RENDERER, 'function notifyAiTaskDone(');
  assert.ok(body.includes('isSubagent'), '子代理窗口不弹通知');
  assert.ok(body.includes('isFocused()'), '窗口已聚焦则不打扰');
  assert.ok(body.includes('flashFrame(true)'), '未聚焦时应让任务栏闪烁');
  assert.ok(body.includes('flashFrame(false)'), '聚焦后必须复位闪烁');
  assert.ok(body.includes('showSystemNotification('), '应弹自绘浮窗');
});

test('API 模式任务结束调用通知，并带 AI 回复摘要', () => {
  const body = bodyFrom(HARNESS_IPC, "if (isApiTransportProvider(ctx.providerId)) {", 1600);
  assert.ok(
    /const result = await sendApiMessage\(/.test(body),
    'API 分支应先拿到 sendApiMessage 的结果',
  );
  assert.ok(body.includes('notifyAiTaskDone(ctx, result.text || result.error)'), '结束时应带回复摘要或错误原因弹通知');
});

test('轮数耗尽/工具关闭也通知（任务被截断，不能静默）', () => {
  const body = bodyFrom(HARNESS_IPC, 'const result = await sendApiMessage(', 700);
  assert.ok(body.includes("result.code === 'rounds_limit'"), '轮数耗尽必须纳入通知条件');
  assert.ok(body.includes("result.code === 'tools_disabled'"), '工具关闭导致的中止也必须通知');
  assert.ok(body.includes('const taskEnded ='), '通知条件应集中成 taskEnded，便于审查');
});

test('用户主动停止 / 报错不通知（避免噪声）', () => {
  const body = bodyFrom(HARNESS_IPC, 'const result = await sendApiMessage(', 700);
  assert.ok(
    /const taskEnded = result\.success \|\| result\.code === 'rounds_limit' \|\| result\.code === 'tools_disabled';/.test(body),
    '只允许成功/轮数耗尽/工具关闭三种结束通知',
  );
  assert.ok(!/taskEnded[^;]*'stopped'/.test(body), '主动停止不能进入通知条件');
});

test('通知正文压成单行并截 120 字，避免 64K 输出整段塞进浮窗', () => {
  const body = bodyFrom(RENDERER, 'function notifyAiTaskDone(');
  assert.ok(body.includes('.slice(0, 120)'), '摘要必须截断到 120 字');
});

test('harness.ts 从同层 renderer 引入通知函数（依赖方向合规）', () => {
  assert.ok(
    /import\s*\{[^}]*notifyAiTaskDone[^}]*\}\s*from\s*'\.\/renderer\.js'/.test(HARNESS_IPC),
    '应从 ./renderer.js（同层 src/app/ipc）引入，不能反向依赖 api-transport',
  );
});