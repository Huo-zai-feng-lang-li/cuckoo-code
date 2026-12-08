---
id: 137
type: fix
title: 最大输出放宽到 64K 与总超时 30 分钟
status: done
branch: fix/137-max-output-64k
created: 2026-12-08
updated: 2026-12-08
---

# 137 最大输出放宽到 64K 与总超时 30 分钟

## 背景

- 用户接自建网关的 `hy4flash-free`（网关目录 `maxOutputTokens=64000`），但 Cuckoo 的 API 连接设置把最大输出硬钳在 32768：输入框 `max`、保存时钳制、主进程归一化三处各钳一次，填 64000 会被静默改回 32768。
- 单次请求总超时默认 10 分钟（`client.ts`）。64K 输出按 132 t/s 约 8 分钟，勉强够；换成 30–50 t/s 的模型要 20–30 分钟，会先撞超时。

## 目标

1. 最大输出 tokens 可填到 64000，界面 / 保存 / 主进程三处上限一致。
2. 默认总超时 600000 → 1800000，覆盖 64K 输出的慢速模型。
3. 边界钳制保持：低于 256 仍取 256，高于 64000 仍取 64000。
4. `finish_reason=length` 时给出可见提示，不再静默停止。

## 非目标

- 不改默认值 8192（新窗口仍按默认，需要更大时手动填）。
- 不改上下文窗口上限 2097152。
- 不做「按模型元数据自动回填」（另立需求）。

## 设计

- `src/ui/harness.html`：`#api-max-output` 的 `max="64000"`；保存时 `Math.min(64000, maxOutput)`。
- `src/app/ui-prefs.ts`：`normApiConnection` 的 `Math.min(64000, ...)`。
- `src/api-transport/client.ts`：默认 `timeoutMs` 改为 1800000，注释同步为 30 分钟。
- `src/api-transport/runtime.ts`：`finish_reason === 'length'` 时发 `notice`，提示输出达到上限、本轮被截断。
- 测试：`test/app/api-prefs.test.js` 覆盖 64000 接受与超限钳制；`test/api-transport/client.test.js` 断言默认 1800000；`test/api-transport/runtime.test.js` 断言截断提示。

## 风险

- 模型真实输出上限低于 64000 时，上游可能截断或返回 400；客户端不再替所有模型封顶到 32K，由用户按模型填写。
- 超时拉长后，真正卡死的请求占用槽位更久；用户仍可手动停止。

## 验收

- `npm run typecheck` / `npm test` / `npm run lint` / `npm run compile` 全绿。
- 设置页可保存 64000，重启后仍为 64000。
