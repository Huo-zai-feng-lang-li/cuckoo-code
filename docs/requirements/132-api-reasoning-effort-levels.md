---
id: 132
type: feature
title: API 连接设置支持 xhigh / max 推理档位
status: implemented
branch: 未切分支（master 直接改）
created: 2026-11-29
updated: 2026-11-29
---

# 132 API 连接设置支持 xhigh / max 推理档位

- 状态：代码与单测完成，待真机点选复测
- 日期：2026-11-29

## 背景

API 窗口的「API 连接设置」里，推理强度只有 `auto / low / medium / high` 四档，最高到 high。用户接的网关/模型支持 `xhigh`、`max` 这类厂商扩展档，但配置层把非法值一律回退 `auto`，选不到也发不出去。

## 改动

| 文件 | 内容 |
|---|---|
| `src/app/ui-prefs.ts` | 新增 `API_REASONING_EFFORTS`（`low/medium/high/xhigh/max`）与 `ApiReasoningEffort` 类型；`normReasoningEffort()` 大小写不敏感归一，非法值仍回退 `auto`，缺省沿用上一级配置（按窗口继承） |
| `src/api-transport/client.ts` | `reasoningEffort` 联合类型扩大到 `xhigh / max`，请求体 `reasoning_effort` 原样透传 |
| `src/ui/harness.html` | 推理强度下拉新增 `xhigh`、`max`；提示改为「auto = 不下发；xhigh / max 仅部分模型支持」 |
| `test/app/api-prefs.test.js` | 新增档位持久化用例：`xhigh`、`MAX`（归一为 `max`）、非法值回退 `auto` |
| `test/api-transport/client.test.js` | `reasoning_effort` 下发用例覆盖 `xhigh` / `max`，`auto` 仍不下发 |

## 边界

- 只扩展可选档位与透传，不改默认值（仍是 `auto`），不改重试/超时/工具循环。
- `xhigh` / `max` 不是 OpenAI 标准档，上游是否接受由模型决定；不支持时网关可能返回 400，此时应改回 `auto`。
- 历史配置无需迁移：旧值合法，非法值继续回落 `auto`。

## 验证

- `npx vitest run test/app/api-prefs.test.js test/api-transport/client.test.js`：25/25 通过。
- `npm test`：171 文件 / 1709 用例通过。
- `npm run typecheck` / `npm run lint`（0 error / 75 既有 warning）/ `npm run compile` 通过。
- 真机：待用户在自己的网关选 `xhigh` / `max` 发一轮确认上游接受。
