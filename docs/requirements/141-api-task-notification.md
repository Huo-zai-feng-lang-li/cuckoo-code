---
id: 141
type: fix
title: API 模式任务结束补完成通知
status: done
branch: feat/141-api-task-notification
created: 2026-12-08
updated: 2026-12-08
---

# 141 API 模式任务结束补完成通知

## 背景

DeepSeek 网页模式任务结束时，若窗口未聚焦会弹自绘浮窗「AI 任务已完成」+ 任务栏闪烁（`src/bridge/intercept/observer.ts:349` → IPC `show-ai-notification` → `src/app/ipc/renderer.ts:47`）。

API 模式（`api-key` / OpenAI 兼容）**完全没有这条链路**：`src/api-transport/runtime.ts` 任务结束时只 `emit` 页面内事件 `assistant-done` / `task-idle`（发给 `ctx.harnessView`），从不触发主进程系统通知。用户切到其他窗口跑长任务时收不到任何完成提醒。

`grep` 全仓确认：`show-ai-notification` 唯一调用方是网页拦截链路，`src/api-transport/` 下 0 处引用通知。

## 目标

- API 模式任务结束（正常完成/轮数耗尽/工具关闭中止）时，行为与网页模式一致：
  - 窗口已聚焦 → 不打扰；
  - 窗口未聚焦 → 弹「AI 任务已完成」浮窗，正文取 AI 最后回复摘要，并让任务栏闪烁；
  - 子代理窗口 → 不通知。
- 不重复实现聚焦判断/闪烁/点击聚焦逻辑，与网页模式共用同一段代码。

## 非目标

- 不改网页模式原有行为。
- 不改 cuckoo-js 模式与其他平台。
- 不新增设置开关（沿用网页模式的默认行为）。

## 设计

- `src/app/ipc/renderer.ts`：把 `show-ai-notification` handler 内的通知逻辑抽成导出函数
  `notifyAiTaskDone(ctx, summary): { success: boolean; skipped?: boolean; reason?: string }`，
  IPC handler 改为调用它，行为不变。
- `src/app/ipc/harness.ts`：API 模式 `sendApiMessage` 返回后（第 531 行附近）调用
  `notifyAiTaskDone(ctx, result.text)`；失败/已停止（`code === 'stopped'`）不通知，避免噪声。
- 依赖方向合规：`harness.ts` 与 `renderer.ts` 同属 `src/app/ipc/`，共同依赖 `../notification-window.js`；
  `src/api-transport/` 不新增对 app 层的依赖。

## 验收

- API 窗口未聚焦时跑完一次对话 → 弹「AI 任务已完成」，点浮窗能把窗口带到前台。
- API 窗口聚焦时跑完 → 不弹。
- 手动停止 / 报错 → 不弹（不制造噪声）。
- 网页模式通知行为不变。
- typecheck / 全量测试 / lint / compile 全绿。

## 实施记录

- `src/app/ipc/renderer.ts`：抽出 `notifyAiTaskDone(ctx, summary)` 并导出；`show-ai-notification` handler 改为委托调用，网页模式行为不变。
- `src/app/ipc/harness.ts`：API 模式 `sendApiMessage` 返回后，`result.success && result.code !== 'stopped'` 时调 `notifyAiTaskDone(ctx, result.text)`。
- 测试：`test/app/api-task-notification.test.js`（6 条），覆盖函数抽取/导出、IPC 委托、三条保护、API 调用带摘要、停止不通知、依赖方向。
- 测试有效性已反证：临时改名 `notifyAiTaskDone` 调用 → 测试立即失败；恢复后通过。
- 验证：typecheck ✓ / **180 文件 1770 用例全过** / lint 0 error / compile ✓。
- 架构：`api-transport` 未新增对 `app` 层依赖（增量 = 0）。
- 未做：真机 `npm start` 验证浮窗外观与闪烁（需重启实例）。