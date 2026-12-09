---
id: 146
type: feature
title: API 会话模型总结标题 + 子代理卡片展开
status: done
branch: feat/146-api-session-title
created: 2026-12-09
updated: 2026-12-09
---

# 146 API 会话模型总结标题 + 子代理卡片展开修复

## 背景与问题

1. **API 会话列表没有模型总结标题**：`deriveSessionTitle()` 只取首条用户原文并截 60 字，所以列表里是「你好啊」「看一下 package.json 的 scripts」这类原始提问；网页模式靠 `nameConversation` 工具写标题，但 API 模式 `nameConversation` 落到网页 sessionStore，与 `api-transport/session-store.ts` 不是同一份数据，模型也从没被要求调用。
2. **子代理完成后点击不展开**：`runAgents` 一个工具代码对应 N 个子代理，第 2 个起走 `createDynamicAgentCard()`，该卡片只有 Live 预览区，没有 Result；完成后 Live 隐藏，整张卡只剩 1px 空壳，点击自然「没有展开」。
3. **结果可能挂错卡**：`esc()` 只转义 `& < >`，不转义引号；`data-tool-code="..."` 遇到 API 的 JSON 参数（`runAgent({"name":...})`）在第一个 `"` 处被 HTML 解析截断成 `runAgent({`。`addToolEnd()` 的 code 精确匹配全部失效，只能退化为「最后一张 run 卡」；同一轮多个工具时结果会错配到别的卡（子代理卡可能拿到 read 的输出并被误标完成）。

## 方案

### A. API 会话标题（模型总结）

- `session-store.ts` 增加 `titleSource: 'default' | 'auto' | 'manual'`，索引/快照双向持久化；旧数据缺字段按 `default` 兼容。新增 `updateApiSessionTitle()` 只改标题，不动消息、目录与 `updatedAt`（避免标题刷新把会话顶到列表最前）；快照缺失或损坏时只更新索引，**绝不写空 messages 快照覆盖可恢复历史**。
- 新增 `api-transport/session-title.ts`：用首条用户消息 + 最新助手回复，请求同一 API 连接生成 ≤12 字标题；清理引号/标点/换行，超长截断；`max_tokens=512`（给推理模型留思考余量）、30 秒超时、失败静默，不打扰主对话。
- `runtime.ts`：首个「无工具调用的最终回复」后异步触发一次（仅 `titleSource === 'default'`）；成功写盘并推 `api-session-title` 事件。`nameConversation` 在 API 模式直写 API 会话标题并标记 `manual`，此后自动标题不再覆盖。
- cuckoo-js 模式：标题请求带按会话固定的专用 `conversation_id`（`cuckoo-js:<sessionId>:title`），复用同一个标题会话，避免每次请求都在网关新建网页会话。
- `harness.html`：监听 `api-session-title`，更新会话列表标题。

### B. 子代理卡片

- `esc()` 补转义 `"` / `'`，修复 `data-tool-code` 截断；历史恢复时把 `t.code` 传给 `addToolEnd`。
- `parseToolCall()` 支持 API 的 JSON 风格参数，正确显示子代理名与任务。
- 动态子代理卡补 Result 区块；`app/subagent.ts` 运行态增加 `result`（≤4000 字），完成/失败时随 `subagents` 事件下发。
- `updateAgentCard()`：动态卡完成时填 Result、按真实状态标成功/失败，并像普通卡一样延迟自动折叠；完成后点击可展开看到各自结果。
- `runAgents` 的 `tool-end` 按 `### 代理名` 拆分聚合输出，回填到对应子代理卡（含第一张绑定卡）；拆分只认已知卡片名，子代理输出内部的 `### 子标题` 不会被误当成新代理。

## 验收

- 新 API 会话首轮完成后，列表标题变为模型总结（不再等于首条提问）；旧会话继续对话后同样升级；标题生成失败不影响对话。
- `runAgents` 两个子代理：每张卡完成后点击都能展开看到自己的结果；失败卡显示「失败 + 错误」；第一张卡只显示自己的 section。
- 同一轮 `read` + `runAgent`：两张卡各自拿到正确结果，子代理卡不再被 read 的结果覆盖。
- 子代理结果内部出现 `### 子标题` 时，不会被拆成另一张卡；只有已知代理名才切分。
- 标题更新遇到快照缺失/损坏时只更新索引，不生成空快照；cuckoo-js 标题请求复用固定专用会话。
- 旧索引（无 `titleSource`）可正常读取；typecheck、全量测试、lint、compile 全绿。
