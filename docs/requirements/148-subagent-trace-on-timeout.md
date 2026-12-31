---
id: 148
type: fix
title: 子代理超时/取消时保留执行轨迹
status: done
branch: fix/148-subagent-trace-on-timeout
created: 2026-12-10
updated: 2026-12-10
---

# 148 子代理超时/取消时保留执行轨迹

## 背景与问题

`runAgent` 默认超时 10 分钟（`SUBAGENT_TIMEOUT_MS`）。超时或用户取消后，父代理（主对话）**只拿到一行错误文本**：

```
ERROR: 子代理执行超时
```

子代理这 10 分钟里读了哪些文件、执行了什么命令、走到第几轮、输出了什么，全部只存在内存里：

- `src/api-transport/subagent.ts` 的 `lastText`、`progress()` 回调都是进程内变量；
- `src/app/subagent.ts` 的 `updateRunning()` 写入 `preview`/`result` 后，`finally` 立刻 `removeRunning()` 删除条目；
- 不落盘、无日志、没有事后查询接口。

**后果**：子代理跑了 10 分钟，父代理一无所获，只能自己重新 `git status` 猜它做了什么；子代理发现但没来得及写入文件的结论全部丢失。用户实际遇到该问题（arch-guard 审计子代理超时）。

## 方案

### A. 在 `runApiSubagent` 内维护中断轨迹并落盘

`src/api-transport/subagent.ts`：

- 新增 `SubagentTrace { agentName, round, entries[], lastText }`。
- 主循环每轮记录：`round`（执行到第几轮）、每次工具调用的 `工具名 + 输出（每条 ≤1500 字）`、最后的模型文本（`onText`/`result.text` 持续更新）。
- `entries` 只保留最近 60 条，防止超长任务把内存撑爆。
- 把主循环包成内部 `loop()`，外层 `try/catch`：捕获到任何异常（超时 abort / 取消 / 请求失败）时调用 `dumpTrace()` 写 `%TMP%/cuckoo-subagent/trace-<jobId>.md`，并在 `err.message` 追加：
  `（中断前的执行轨迹已保存：<path>；可 read 该文件了解子代理做到哪一步。磁盘上的文件改动是真实的，请用 git status / git diff 核对后再继续。）`
- `dumpTrace` 自身失败时静默返回 `null`，**不掩盖原始错误**。

### B. 修复 app 层吞掉底层错误信息

`src/app/subagent.ts` 的 `runApiAgentJob` catch 原本在超时/取消时**硬编码** `子代理执行超时` / `子代理已被用户取消`，丢弃了 `err.message`（其中含轨迹路径）。改为：

- 从底层消息中提取 `（中断前的执行轨迹…` 段落，与真实原因（超时/取消）拼接；
- 避免把 abort 抛出的「子代理已被取消」当成超时原因（语义错位）。

## 影响面

- `src/api-transport/subagent.ts`（轨迹记录 + 落盘）
- `src/app/subagent.ts`（错误信息透传）
- `test/api-transport/subagent.test.js`（+1 用例）
- 不改工具契约、不改 UI 协议；成功路径完全不变（无 trace 写入）。

## 验收

- 子代理超时/取消后，父代理拿到的错误文本包含轨迹文件绝对路径。
- 轨迹文件真实存在，含：代理名、执行到第几轮、每次工具调用名与输出、中断前最后的模型文本。
- 成功完成时不产生 trace 文件（无额外 IO）。
- 轨迹落盘失败时仍抛出原始错误，不掩盖。
- typecheck / 全量测试 / lint / compile 全绿。

## 已知边界（未覆盖，需知悉）

- **只覆盖 API 子代理**（`runApiSubagent`，走 headless + 工具循环）。**网页子代理**（`src/app/subagent.ts` 的隐藏窗口路径，
  `waitForDone` 超时 → `throw new Error('子代理执行超时')`）仍无轨迹：它的进度在渲染进程/网页 DOM 里，主进程拿不到。
  网页子代理超时仍只有一行错误。若后续要覆盖，需要 bridge 侧上报进度（另开需求）。
- 轨迹文件写在 `%TMP%/cuckoo-subagent/trace-<jobId>.md`，**不会被自动清理**（与既有的 `result-*.txt`/`diff-*.diff` 同目录同策略）。
- 轨迹只保留**最近 60 条**工具调用（每条输出 ≤1500 字），更早的会被丢弃；模型文本只留最后 4000 字。
