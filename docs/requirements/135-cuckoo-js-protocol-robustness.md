---
id: 135
type: fix
title: cuckoo-js 回填协议健壮性（多块结构/退出码/思考/usage/停止）
status: done
branch: refactor/layering-compaction
created: 2026-12-02
updated: 2026-12-02
---

# 135 cuckoo-js 回填协议健壮性

- 状态：已完成
- 日期：2026-12-02

## 背景

真实 Cuckoo Code + 本地豆包工作网关（`toolMode=cuckoo-js`）端到端验证发现：

1. 同一轮多块结果被拼成一段弱结构文本，外层固定 `success:true`，某块失败也显示成功；逐块截断后再整体截断会吃掉后面的块。
2. `bash/pwsh` 非零退出被当成块成功，`node --test` 失败仍显示“成功”。
3. 未闭合 ` ```run ` 不被围栏检测识别，可能无提示并把半截代码带进历史。
4. 思考内容实时透传但不落盘，重载会话后消失。
5. 网关不返回 usage，UI 没有可区分的展示；`usageTotal` 为空。
6. Cuckoo 显式 stop 请求 `/v1/chat/completions/stop` 在网关 404。

## 改动

| 文件 | 内容 |
|---|---|
| `src/api-transport/cuckoo-js.ts` | 新增 `formatCuckooBatch`：块号、逐块成败、总数/成功/失败汇总、按总预算分配正文；`clipMiddle` 小预算保护 |
| `src/api-transport/cuckoo-js-loop.ts` | 多块改用 batch 格式化；`hasNonZeroExit` 把 `[exit code: N]`（N≠0）标为块失败；失败块优先保留 output；`cuckooFenceState` 识别 `run`；assistant 落盘 `think`；无 usage 时发 `estimated:true` 估算且不写入 `usageTotal`；`tool-end` 事件同步使用块级 success |
| `src/api-transport/client.ts` | `ApiChatMessage` 增加 `think?: string` |
| `src/api-transport/runtime.ts` | `getApiHistory` 回传 `think`；有 think 无 text 的 assistant 也保留 |
| `src/ui/harness.html` | 历史映射保留 `think`；usage 徽标显示 `API ≈N tok` 和估算提示；工具卡片按 `payload.success` 显示完成/失败 |
| `D:\Desktop\doubao-work-gateway-main\native\model-api.mjs` | 新增 `POST /v1/chat/completions/stop`，按 `conversation_id` abort 在途上游 |
| 测试 | 多块结构/失败/退出码、未闭合 `run`、usage 估算、think 回传、网关显式 stop |

## 边界

- 只改 cuckoo-js 回填协议与停止路由，不改原生 tools 模式、不改模型提示词、不改网关上游请求字段。
- 真实 profile（`profile-1795569332441-p0ka2g`）的 `contextWindow` 已从 1000000 对齐到厂商上限 524288；`maxOutputTokens` 保持 32768。
- 内部工具轮仍按原设计不进入可见历史；思考持久化只恢复最终可见 assistant。
- 网关 usage 仍不是上游真实 token；`max_tokens` 仍未转发，实际输出上限由上游模型决定。

## 验证

- Cuckoo：`npm run typecheck`、`npm test`（171 文件 / 1718 用例）、`npm run lint`（0 error / 75 既有 warning）、`npm run compile` 通过（均在最后 UI 卡片状态改动之后复跑）。
- 网关：`npm test`（74/74）、`npm run check` 通过，新增 stop 用例验证 `stopped=true`、上游 abort、不补 `[DONE]`。
- 真实 E2E：隔离 fixture + 临时 home/userData + 真实网关；13 条消息、7 个模型轮次、4 次多块回填（4/2/3/2 块）；`node --test` 块标失败、独立统计块标成功；生成并读回 `reports/e2e-fixed.md`；重载后思考块恢复；usage 徽标显示估算；stop 后网关 metrics 为 `cancelled`。
- 清理：已停止临时 Electron/Node 进程，删除临时 `home2`、`cuckoo-e2e-session2`、CDP 脚本、启动日志与旧版冲突报告，仅保留 `fixture` 与 `reports/e2e-fixed.md` 作证据。
- 网关侧文档：`D:\Desktop\doubao-work-gateway-main\.agents\handoff.md`、`docs/native-protocol.md`、`docs/validation-native.md` 已同步 stop 接口与 74 项测试结果。

