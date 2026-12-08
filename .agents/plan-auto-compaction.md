# 计划：API 模式自动上下文摘要（需求 140）

## 目标

- 上下文估算达到输入预算 85% 时，自动把较早轮次压缩成结构化摘要。
- 最近轮次保留原文，摘要只覆盖旧内容；摘要后回落到约 65% 预算，留出工具输出空间。
- 用当前模型做摘要，不用弱模型；结构化 prompt 保留目标、决策、路径、命令、错误、未完成项。
- 失败/空摘要/超时回退到原裁剪逻辑，并明确提示，不静默降质。
- 设置页可关闭；默认开启。

## 非目标

- 不改 cuckoo-js 模式（会话历史由网页侧维护）。
- 不做多级递归摘要服务；只在单次摘要输入放不下时逐条裁剪旧工具输出。
- 不承诺零信息损失；通过保留最近轮次、结构化摘要和可见提示降低损失。

## 设计

- 新增 `src/api-transport/compaction.ts`：
  - `planCompaction(messages, { inputBudget, threshold=0.85, target=0.65, keepRecentTurns=6 })`
  - 保留至少最近 6 轮且不少于预算 20% 的原文；其余为待摘要旧轮。
  - `buildSummaryMessages(plan, contextWindow)`：system 指令 + 旧轮 transcript + 已有摘要。
  - `mergeSummaryIntoSystem(messages)`：请求前把摘要并进首条 system，兼容只接受单 system 的上游。
- `runtime.ts`：
  - 每轮模型请求前 `maybeCompact`，满足阈值才调用；摘要请求不携带 tools。
  - 摘要成功：替换旧轮为一条 `compaction:'summary'` 的 system 消息；持久化。
  - 摘要失败：发 notice，继续原有 `trimHistory`。
  - 摘要只在 native 模式启用；`prepareApiTurn` 不再提前做 token 裁剪，交给压缩/裁剪链路。
- `context.ts` / `session-store.ts`：裁剪与持久化保留所有前导 system（含摘要）。
- `ui-prefs.ts` / `harness.html`：新增 `autoCompact` 默认 true；设置页开关。
- 编辑历史/导入旧历史时清除摘要，避免摘要与截断后的原文不一致。

## 验证

- 纯函数测试：阈值、保留最近轮、已有摘要合并、transcript 截断、system 合并。
- 上下文测试：多条前导 system 不被裁掉。
- 设置测试：默认开启、可关闭、归一化。
- `npm run typecheck` / `npm test` / `npm run lint` / `npm run compile`。
- 真机：长会话触发一次摘要，确认只发一次、最近原文保留、UI 有提示、后续工具调用正常。

## 风险

- 摘要有损；最近轮次和结构化字段是主要缓解。
- 纯思考模型可能把摘要预算烧在 reasoning 上；空正文时用本地抽取摘要兜底，不再直接丢旧轮次。
- 摘要多一次模型调用；默认 85% 才触发，避免频繁。

## 结果

- 已创建 `src/api-transport/compaction.ts`，实现阈值规划、transcript 渲染、模型摘要 prompt、本地抽取兜底、请求前 system 合并。
- `runtime.ts` 每轮请求前自动摘要；native 不再提前 token 裁剪；摘要失败自动落本地抽取摘要。
- 设置页新增“自动压缩上下文”，默认开；`ui-prefs` 已归一化并支持持久化。
- 验证：`npm run typecheck`、`npm test`（1760）、`npm run lint`（0 error）、`npm run compile`、`npm run build:win:local` 全通过。
- 安装包：`dist/cuckoo-code-win-v0.10.258.exe`，2026-12-08 18:16，218,921,306 字节，SHA256 `09D8C422210C399EC70249345BF0E8801991843F8ADF8596CC4640A9280F7E2A`。
