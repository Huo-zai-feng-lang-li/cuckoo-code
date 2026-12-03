---
id: 133
type: refactor
title: compaction 迁至 bridge 层并改为注入
status: done
branch: refactor/layering-compaction
created: 2026-12-02
updated: 2026-12-02
---

# 133 compaction 跨层重构

- 状态：已完成
- 日期：2026-12-02

## 结果

- `src/bridge/compaction.ts` 已承接原 `session/compaction.ts`，内部 `../bridge/*` import 改为 `./*`。
- `src/overlay/events.ts` 已删除 `session/compaction.js` 直接 import；`wireEvents` 增加 `compaction` 注入，压缩动作统一走注入实现；未注入时安全降级，不再让按钮抛错。
- `src/bridge/entry.ts` 已注入 `runCompaction / checkPendingCompact / checkPendingInit / checkPendingSwitchShare / checkPendingTruncate`；`prepareSwitchShare / prepareTruncate` 保留原用法。
- `test/bridge/compaction.test.js` import 已改到新路径。
- 验证：`npm run typecheck`、`npm test`（171 文件 / 1718 用例）、`npm run lint`（0 error / 75 既有 warning）、`npm run compile` 全部通过。

## 背景

按 `docs/arch/02-dependency.md` 依赖矩阵扫描 `src/**/*.ts`，9 条跨层违规中有 4 条来自 `src/session/compaction.ts`：

- `session/compaction.ts` → `overlay/chat-input.js` / `overlay/panel.js`（session 不可依赖 overlay）
- `overlay/events.ts` → `session/compaction.js`（overlay 不可依赖 session）
- `bridge/entry.ts` → `session/compaction.js`（bridge 不可依赖 session）

根因：compaction 是跨层编排器，同时驱动 UI（overlay）与网络链路（bridge/observer、retry、watchdog），放在 session 层必然双向冲突。

## 改动

| 文件 | 内容 |
|---|---|
| `src/session/compaction.ts` → `src/bridge/compaction.ts` | git mv；内部 `../bridge/*` 改为 `./*` |
| `src/overlay/events.ts` | 删除 compaction import，改 `compactionApi` 转发；`wireEvents` 内接收实现 |
| `src/bridge/entry.ts` | import 改 `./compaction.js`；`wireEvents({ compaction })` 注入 |
| `test/session/compaction.test.js` → `test/bridge/` | 移动 + 改路径 |

## 边界

- 只改位置与注入方式，不改压缩算法、重试/超时、UI 文案。
- `sendToChat` / `showToast` 仍由 compaction 直接调用 overlay（bridge → overlay 合法）。
- 动态 `require("electron")` 不变。

## 验证

- `npm run typecheck` 通过
- `npm test` 全量通过
- `npm run lint` 0 error
