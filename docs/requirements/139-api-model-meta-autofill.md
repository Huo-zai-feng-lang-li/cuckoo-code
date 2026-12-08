---
id: 139
type: feature
title: API 模型元数据自动回填与新窗口继承连接
status: done
branch: fix/137-max-output-64k
created: 2026-12-08
updated: 2026-12-08
---

# 139 API 模型元数据自动回填与新窗口继承连接

## 背景

137 解决了「最大输出被钳到 32768」和「截断无提示」，但每换一个模型、每开一个新窗口，仍要手填上下文窗口和最大输出：

- 选模型只取了 `id`，网关 `/v1/models` 返回的 `max_input_tokens` / `max_output_tokens` 被丢掉。
- 新窗口没有 profile 时回落到全局默认 131072 / 8192；对 1M 上下文、64K 输出的模型等于每次重新手填。
- 默认工具轮数 64 对长任务偏紧，用户已确认改 150。

## 目标

1. 用户在模型下拉里**手动选模型**时，按 `/v1/models` 元数据自动填入上下文窗口和最大输出；两个输入框仍可手改。
2. 新窗口未单独配置时，继承**上次保存的连接**（Base URL、模型、上下文、输出、工具轮数等），不再回落到 131072 / 8192。
3. 继承永不含 API Key、连接显示名、窗口补充指令，避免跨窗口串 Key 或串提示词。
4. 默认工具轮数 64 → 150；用户未配置过时的兜底值同步。
5. 默认上下文/输出按用户后续明确要求改为 **960000 / 64000**；模型元数据缺失时仍可手改。

## 非目标

- 不做自动压缩 / 摘要（P2，默认关）。
- 不自动改已保存 profile 的值；自动回填只发生在用户点选模型时。
- 不解析非 OpenAI 兼容的模型列表格式；`/v1/models` 无元数据时保持输入框原值。

## 设计

### 元数据链路

- `src/app/ipc/harness.ts`：`harness-api-models` 在原有 `models` 之外返回 `modelMeta`：
  `{ [id]: { maxInputTokens?, maxOutputTokens? } }`，来源 `max_input_tokens` / `max_output_tokens`，非正数与非有限值丢弃。
- `src/ui/harness.html`：`refreshApiModels` 缓存 `apiModelMeta`；`setApiModel(model, closeMenu, applyMeta)` 新增第三参，只有用户点击选项时传 `true`。
- 回填钳制与保存一致：上下文 8192–2097152，最大输出 256–64000。模型标 128K 输出时客户端仍封顶 64K（137 的产品上限）。
- 刷新列表、默认选中首项不触发回填，避免打开设置页就改掉用户已保存的值。

### 新窗口继承

- `ApiTransportPrefs` 新增可选 `lastUsed`（`ApiConnectionPrefs`，永不含 Key）。
- `getApiConnection` 查找顺序：当前 profile → `lastUsed`（剥离 `apiKey` / `label` / `systemPrompt`）→ 全局默认。
- 旧版本升级时还没有 `lastUsed`：`normApiTransport` 用最后一个 profile 兜底生成（仍剥离 Key），避免新窗口退回 8192。
- `setApiConnection` 每次保存同时写 `byProfile[id]` 和 `lastUsed`（Key 置空）。
- `normApiTransport` 归一化并强制清空 `lastUsed.apiKey`；`redactPrefsForRenderer` 同样脱敏，渲染进程拿不到明文。
- 迁移逻辑不需要改：`lastUsed` 无 Key，不参与加密。

### 默认值

- `DEFAULTS.apiTransport.maxToolRounds` 64 → 150。
- `harness.html` 输入框 `value="150"`，打开设置时的兜底与保存解析兜底同步为 150；提示文案「长任务建议 150+」。

## 行为对照

| 场景 | 改前 | 改后 |
| --- | --- | --- |
| 换模型 | 上下文/输出保持旧值，要手填 | 点选即按模型元数据填入，仍可手改 |
| 新窗口 | 131072 / 8192 | 继承上次连接；无 Key / 显示名 / 窗口指令 |
| 默认工具轮数 | 64 | 150 |
| 网关无元数据 | — | 输入框保持原值，不猜 |

## 测试

- `test/app/api-prefs.test.js`
  - 「其它窗口仍走全局默认」改为继承上次连接（`http://b/v1` / `model-b`），且 `apiKey` 为空。
  - 新增：继承上下文 960000 / 输出 64000，不继承 Key、label、systemPrompt；落盘 `lastUsed.apiKey` 为空。
  - 新增：默认工具轮数 150。
  - 新增：升级后没有 `lastUsed` 时，用最后一个 profile 兜底继承，且不继承 Key。
  - 渲染进程脱敏断言补充 `lastUsed.apiKey === ''`。
- 手工验证：`GET http://127.0.0.1:3065/v1/models` 的 `hy4flash-free` 返回 `max_input_tokens=960000`、`max_output_tokens=64000`。

## 风险

- 老用户第一次升级后，新窗口会继承上次连接而不是全局默认；这是预期变化，旧全局值仍作为最后兜底。
- 网关模型元数据可能标得比实际可用大（例如按账号限流），自动回填后仍可能 400；输入框可手改，且 137 的截断提示可见。
- 继承不含 Key：若用户依赖「全局 Key + 新窗口直接用」，需要在窗口里重新填一次 Key；本地无鉴权网关不受影响。

## 验收

- 新窗口打开设置：显示上次连接的 Base URL / 模型 / 上下文 / 输出 / 轮数，Key 为空。
- 模型下拉点选 `MiniMax-M4`：上下文变 1000000，输出变 64000（128K 被封顶）。
- 点选 `hy4flash-free`：上下文 960000，输出 64000。
- 不点模型、只刷新列表：输入框不变。
- `npm run typecheck`、`npm test`（1750）、`npm run lint`、`npm run compile` 全绿。

## 当前进度

- 已完成：上述代码与测试；typecheck / 1750 tests / lint / compile 通过。
- 已完成（2026-12-08 后续调整）：默认上下文 960000、最大输出 64000；`normApiConnection`、设置页输入框、加载/保存兜底同步。
- 已打包：`dist/cuckoo-code-win-v0.10.258.exe`（208.8 MB，2026-12-08 17:40），覆盖安装后生效。
