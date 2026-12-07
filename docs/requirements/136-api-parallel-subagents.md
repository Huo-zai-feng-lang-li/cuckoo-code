# 136 API 窗口并行子代理

## 背景

API Key / OpenAI 兼容窗口（`providerId=api-key`）没有网页、也不注入 bridge preload，现有子代理依赖「隐藏网页窗口 + bridge 注入」，因此 `runAgent` / `runAgents` 在 API 模式被硬编码禁用。用户的高频用法是：并行派多个子代理改同一个项目，以及派只读子代理用干净上下文审计父代理的改动。

## 目标

1. API 窗口可直接调用 `runAgent` / `runAgents`，一次并行多个 headless 子代理。
2. 子代理拥有独立消息上下文，不污染父对话历史。
3. 并行改同一文件不静默丢改动：edit / write / deleteFile 的读改写临界区加进程内文件锁。
4. 子代理可声明写作用域，越界写入直接拒绝。
5. 只读子代理自动获得父代理改动的 git diff 证据，审计不靠父代理自述。
6. 取消 / 超时 / 关窗 / 停止父会话都能中止子代理，不泄漏请求与窗口。
7. 复用现有子代理进度 UI（伪 windowId），不新增一套面板。

## 非目标

- 不复用 DeepSeek 网页子代理（登录态、代理、账本混写、风控）。
- 不引入 git worktree 或跨进程文件锁。
- 不做子代理模型覆盖（后续需求）。

## 设计

### 1. 统一作业入口

`runAgent()` 在创建隐藏窗口前判断父窗口 `providerId`：

- API provider → `runApiAgentJob()`，进程内 headless 执行。
- 网页 provider → 现有隐藏窗口逻辑不变。

两者共用并发信号量、`running` 进度表、`cancelSubagentsByParent()` 与停止按钮。API 作业使用负 windowId 伪 ID，复用现有按 windowId 渲染的进度卡片。

### 2. API 子代理运行器

新增 `src/api-transport/subagent.ts`：

- 用父窗口的 API 连接配置与项目目录，独立 `messages` 数组。
- 原生 function calling 循环：`streamChat` → 执行 tool_calls → 回填 `tool` 消息 → 直到无工具调用。
- 工具集 = 注册表全量 − 子代理禁用集；若 agent frontmatter 声明 `tools`，再做物理过滤（不是提示词约束）。
- 禁用：`runAgent` / `runAgents`（防递归）、`attachFile`、`todoWrite`（不污染父计划）、`goalDone` / `nameConversation`（不操作父窗口）、`remember` / `forgetMemory`（不写父记忆）、snapshot 系列、`openBrowserWindow` / `injectJS`。
- 轮次默认 20，上限 50；输出上限 12000 字符，超长落临时文件并返回路径。
- 子代理工具执行走 `executeApiToolCall` 的 silent 模式：不推父窗口计划事件，不触发 UI 副作用。

### 3. 文件锁

新增 `src/infra/file-lock.ts`：

- 进程内 `Map<规范化绝对路径, Promise 链>`，只包住 edit / write / deleteFile 的「读 → 改 → 写」临界区（毫秒级），不包模型思考。
- 路径 key 在 Windows 转小写并 `path.resolve`，避免大小写/相对路径绕过。
- 锁内不重新读取用户意图，只保证串行；第二个写入者看到的是第一个写入后的内容。
- 超时 60 秒兜底，防止异常持锁。

### 4. 写作用域

新增 `src/infra/agent-scope.ts`：

- `runAgent` 新增可选 `files: string[]`，支持文件或 `dir/**` 形式；父代理派活时必须声明，`runAgents` 会校验同批次任务作用域不重叠。
- `executeApiToolCall` 把 `__agentWriteScope` 注入工具参数，edit / write / deleteFile 在落盘前用 picomatch 校验，越界返回明确错误。
- 未声明作用域时保持旧行为（兼容网页子代理与手工调用）。

### 5. 审计证据

`runApiSubagent` 执行前采集：

- `git status --porcelain`
- `git diff --stat`
- 只读子代理额外注入 `git diff` 全文；全文超长落临时文件，消息里给路径和摘要。
- 非 git 项目明确标注「无自动 diff」，避免模型假装看到。

只读判定：agent 声明了 `tools` 且全部属于只读集合（read / readLines / glob / grep）。

### 6. 生命周期

- 父会话 stop：`harness.ts` 的 API 分支先 `cancelSubagentsByParent()` 再 `stopApiSession()`。
- 关窗：`entry.ts` 的 closed 回调取消该窗口全部 API 子代理。
- 单个取消：现有 `subagent-cancel` IPC 传伪 windowId，`cancelSubagentsByParent()` 识别 API 作业走 AbortController，而不是 destroy 窗口。
- 超时：默认沿用 `SUBAGENT_TIMEOUT_MS`（10 分钟），超时 abort 并返回明确错误。

## 边角清单

| 场景 | 处理 |
| --- | --- |
| 两个子代理同时 edit 同一文件 | 文件锁串行；第二次基于第一次结果匹配，匹配不到会明确报错，不静默覆盖 |
| 两个子代理同时 write 同一文件 | 串行，后写者覆盖前者；`runAgents` 若声明了重叠作用域直接拒绝 |
| Windows 路径大小写 / 反斜杠 | 锁 key 统一 resolve + 小写；作用域统一正斜杠 |
| 相对路径 / `..` 越界 | 先 resolve 再校验，拒绝项目外路径 |
| 符号链接 | 沿用现有工具行为，不额外放开；作用域按字面路径校验 |
| 子代理递归派子代理 | 子代理工具集物理移除 runAgent/runAgents，且 `__agentDepth` 兜底 |
| 子代理调用 todoWrite | 物理移除，避免覆盖父对话计划 |
| 子代理调用 goalDone / nameConversation | 物理移除，避免操作父窗口 |
| 父窗口停止 | 先取消子代理，再中止父请求 |
| 关闭父窗口 | 取消该窗口全部 API 子代理，清定时器 |
| 单个子代理取消 | 伪 windowId → AbortController，tool 调用返回「已取消」 |
| API 未配置 / 连接测试失败 | 派活前返回明确错误，不创建作业 |
| cuckoo-js 工具模式 | 子代理明确拒绝，提示切 native（cuckoo-js 白名单不含子代理） |
| 非 git 项目 | 审计证据标注不可用，不阻塞执行 |
| diff 超大 | 落临时文件，消息只带摘要与路径 |
| 子代理输出超长 | 截断 + 落临时文件 |
| 子代理轮次耗尽 | 返回已有文本 + 明确「轮次用尽」标记 |
| 模型不调用工具直接答复 | 视为完成，返回文本 |
| 工具参数 JSON 非法 | 回填 tool 错误，让模型自纠，不中断整个作业 |
| 工具执行抛异常 | 回填错误文本，不拖垮父会话 |
| 429 / 5xx | 复用 streamChat 的重试与超时；超时错误与用户取消区分 |
| 并发上限 | 复用 `MAX_CONCURRENT_AGENTS` 信号量，与网页子代理共享 |
| 进度 UI | 伪负 windowId 注册进 running 表，卡片可显示/取消；负数不查 windowContext |
| 父代理上下文污染 | 子代理独立 messages；父只收到最终摘要 |
| 子代理读到父代理未落盘的改动 | 证据来自磁盘 git diff；未落盘改动本就不存在，提示以 diff 为准 |
| 只读 agent 声明了写工具 | 不视为只读，不注入完整 diff（避免把 diff 当写授权） |
| agent tools 声明为空 | fail-closed：无可用工具，直接报错 |
| 同一批 runAgents 作用域重叠 | 派活前拒绝，列出冲突任务 |
| 删除文件后再 edit | 锁串行后按现有「文件不存在」错误返回 |

## 验收

1. `npm run typecheck`、`npm test`、`npm run lint`、`npm run compile` 全绿。
2. 单测覆盖：文件锁串行、作用域越界、API 子代理工具循环与禁用集、runAgents 重叠校验、tool-loop 新契约。
3. 真实 API e2e：
   - 并行两个子代理在隔离目录各写一个文件，均落盘且内容正确。
   - 两个子代理同时改同一文件，无静默丢失（串行后内容可解释）。
   - 只读子代理能拿到父代理改动的 diff 并指出真实差异。
   - 停止父会话能中止在途子代理。
