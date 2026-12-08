---
id: 142
type: fix
title: API 子代理工具轮数跟随父代理配置
status: done
branch: feat/142-subagent-follow-parent-rounds
created: 2026-12-08
updated: 2026-12-08
---

# 142 API 子代理工具轮数跟随父代理配置

## 背景

需求 136 引入 API 模式子代理时，工具轮数用的是子代理自己的独立常量：

```ts
// src/api-transport/subagent.ts:47-48
const DEFAULT_MAX_ROUNDS = 20;
const HARD_MAX_ROUNDS = 50;
```

由此产生两处与主代理不一致：

1. **硬顶 50 压制 agent 配置**：`maxTurns: 100` 会被 `Math.min(HARD_MAX_ROUNDS, ...)` 静默压到 50，用户配了却不生效。
2. **与主代理设置脱节**：主代理 `maxToolRounds` 默认 150（可配 1~500），子代理完全不读这个值。用户在 API 设置里调到 300，子代理仍是 20/50。

而**上下文窗口与最大输出**早已随 `getApiConnection(prefs, ctx.profileId)` 继承父窗口（`subagent.ts:248`、`:300-304`），实测 `inputBudget` / `outputReserve` 与主代理完全一致。只有轮数是例外。

## 目标

- 子代理工具轮数**跟随父代理** `conn.maxToolRounds`，与上下文窗口/最大输出保持同一继承策略。
- agent frontmatter 的 `maxTurns` 仍然优先；未声明时用父代理配置。
- 移除 `HARD_MAX_ROUNDS = 50` 对 `maxTurns` 的静默压制。
- 保留一个防失控上限，与主代理一致（500），避免无限循环。

## 非目标

- 不改网页模式（bridge）子代理的轮数逻辑，它沿用 `cfg.maxTurns` 既有行为。
- 不改 `lastUsed` 继承策略（`maxToolRounds` 已随之继承）。
- 不引入成本/并发限制（用户明确表示不考虑成本）。

## 设计

`src/api-transport/subagent.ts`：

- 删除 `DEFAULT_MAX_ROUNDS = 20` / `HARD_MAX_ROUNDS = 50` 这两个独立常量。
- 轮数改为：
  ```ts
  const parentRounds = Number(connection.maxToolRounds) > 0
    ? Math.round(Number(connection.maxToolRounds))
    : 150;                       // 与 ui-prefs DEFAULTS 一致
  const maxRounds = Math.max(1, Math.min(500,   // 与主代理钳制上限一致
    Number(req.agent.maxTurns) > 0 ? Math.round(Number(req.agent.maxTurns)) : parentRounds));
  ```
- 优先级：agent `maxTurns`（若声明）→ 父代理 `maxToolRounds` → 150 → 钳制 1~500。
- 轮次用尽的兜底文案（`subagent.ts:384-385`）已含 `maxRounds` 变量，自动反映新值。

## 验收

- 父代理设 `maxToolRounds=300`，未声明 maxTurns 的子代理可跑 300 轮。
- agent 声明 `maxTurns: 100` 时，实际生效 100（不再被压到 50）。
- agent 声明 `maxTurns: 9999` 时被钳到 500（与主代理一致）。
- 父代理配置缺失/非法时回退 150。
- 上下文窗口与最大输出行为不变（仍继承父窗口）。
- typecheck / 全量测试 / lint / compile 全绿。

## 风险

- 3 路并发 `runAgents` 时，每路可跑 500 轮 → 工具调用次数与耗时显著增加。用户已明确接受。
- 子代理 headless 且中间过程不可见，轮次上限是唯一的失控兜底；提高到 500 后，失控子代理会占用更长时间。缓解：用户可手动停止（`cancelSubagentsByParent` 已实现）。