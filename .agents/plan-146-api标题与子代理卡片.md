# 计划：146 API 会话总结标题 + 子代理卡片展开

## 阶段 1：定位与取证（已完成）

- 探针 `temp_probe_subagent.cjs` 复现：
  - 动态子代理卡 `sections = [Live]`，完成后 `bodyH = 1px`，点击无内容。
  - `data-tool-code` 实际值 `runAgent({`，JSON 参数被引号截断。
  - 普通单子代理卡点击可展开（`bodyH=158`），说明委托本身没坏，坏在动态卡无内容 + 代码匹配错配。

## 阶段 2：会话标题

- `session-store.ts`：`titleSource` + `updateApiSessionTitle()`，旧索引兼容。
- 新增 `session-title.ts`：标题生成与清洗。
- `runtime.ts`：首轮最终回复后异步生成；`nameConversation` 路由到 API 会话。
- `harness.html`：`api-session-title` 更新列表。

## 阶段 3：子代理卡片

- `harness.html`：`esc` 转义引号；`parseToolCall` 支持 JSON 参数；动态卡加 Result；完成填结果/折叠/失败态；`runAgents` 结果按代理名拆分回填；历史恢复传 code。
- `app/subagent.ts`：`RunningSubagent.result`，完成/失败时下发。

## 阶段 4：验证

- 新增/更新单测：`session-title`、`session-store` 标题来源、`harness` 引号转义与动态卡结构、`subagent` 结果下发。
- 探针复测：单卡 / 两卡 / 多工具同轮。
- `npm run typecheck`、`npm test`、`npm run lint`、`npm run compile`。
- 更新 changelog、handoff、docs 索引。
