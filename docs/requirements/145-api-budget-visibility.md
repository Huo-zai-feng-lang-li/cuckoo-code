---
id: 145
type: feature
title: API 上下文预算可见性（设置弹窗实时提示 + 状态栏容量显示）
status: done
branch: feat/145-api-budget-hint
created: 2026-12-08
updated: 2026-12-09
---

# 145 API 上下文预算可见性

## 背景

真实困惑（用户实测）：「上下文窗口设 7 万、对话才 6 万，是不是就会触发裁剪？」

根因是 UI 表达缺陷，不是逻辑缺陷：

- 「上下文窗口」字段字面像「对话历史能有多长」，实际是**输入 + 输出共用总量**；
- 「最大输出」看起来独立，实际**从窗口里扣除**；
- 结果：窗口 70000 + 输出 64000 时，`resolveContextBudget` 算出 `inputBudget = 512`（`context.ts:96` 的兜底值），6 万对话会被几乎清空，但界面上没有任何提示。

用户原话：「是不是需要描述清楚了，不然还以为是上下文窗口不是专门给对话历史用的容量」。

次要问题：状态栏「对话上下文」只显示数字，没有容量上限参照，用户无法判断离危险线还有多远。

## 目标

1. API 设置弹窗把「输入+输出共用」表达清楚，并在两个输入框下实时显示**对话历史可用 token**；按「预算占窗口比例」三态着色（正常灰 / 偏紧橙 / 塌陷红）。
2. 状态栏显示 `对话上下文: 6.54万 / 97.9万`，给出容量上限参照。
3. 输入框工具组末尾（增强提示词按钮之后）增加**上下文占用环**，按占比三态着色，85% 与自动压缩触发线对齐。
4. 发送/停止按钮去掉原生 `title`（纯图标无需 hover 黑框），语义改用 `aria-label`。

## 非目标

- 不改 `resolveContextBudget` 的算法、阈值、兜底值。
- 不改网页（DeepSeek）模式的压缩判定。
- 不加保存拦截（仅提示，不阻止保存）。
- 不写死 512K = 524288 之类厂商常量（各模型容量不同）。
- 环形不做精确 token 计量展示，只表达「离压缩还有多远」的粗略占比。

## 设计

### 1. 设置弹窗（`src/ui/harness.html`）

- 1508-1516 行标签文案：
  - 上下文窗口 hint → `（输入+输出总量，按模型实际填）`
  - 最大输出 hint → `（从窗口扣除）`
  - 删除原 `512K = 524288` 举例（非所有模型一致）。
- 该行下方新增 `<div class="enh-hint" id="api-budget-hint"></div>`。
- 新增 `updateApiBudgetHint()`，监听两个输入框 `input` 事件、工具调用方式与「允许工具调用」的 `change` 事件；`fillApiTransportForm` 后也调用一次。
- 工具占用用常量 `API_TOOLS_TOKENS = 4495`（当前 26 个工具经 `buildOpenAiTools()` + `estimateJsonTokens()` 实测），加注释说明工具增减需同步；测试会与后端实测值比对，防止常量漂移。
- **工具 token 只在 native 且「允许工具调用」开启时扣除**；cuckoo-js 模式与关闭工具调用时后端 `tools=[]`，前端也按 0 扣除，避免小窗口误报红色。
- **展示升级为「校验条」**（原为裸文字，与上方 label 的灰字 hint 同款，用户容易忽略）：
  - 底色 + 数字单独加粗（`.bb-num`，`tabular-nums` 防跳动）；左侧 3px 色条已按用户要求去掉；
  - 三态只换 class，颜色走主题变量（深浅色自适应），不再硬编码 `#ff6b7a` / `#f5a623`；
  - `role="status"` + `aria-live="polite"`，配置改动时读屏可播报。
- **「万」显示保留两位小数**：`512 -> 0.05 万`，不再四舍五入成 `0.1 万`；大预算仍保留一位小数。
- **三态着色按相对比例**（原实现 `inputBudget < 20000` 是缺陷：100 万窗口下 2 万仅占 2% 却要跌破才报警）：
  | 状态 | 条件 | 表现 |
  |---|---|---|
  | 正常 | 预算 ≥ 窗口 25% | 蓝 `--accent` + `--accent-soft` 底 |
  | 偏紧 | 10% ≤ 占比 < 25% | 橙 + 淡橙底 |
  | 塌陷 | 占比 < 10% 或预算 == 512 兜底值 | 红 + 淡红底 |

### 1b. 修复 `.cuckoo-hidden` 只对 `.switch-countdown` 生效

原 CSS 仅有 `.switch-countdown.cuckoo-hidden { display: none; }`，`.budget-bar` 与 `.ctx-ring` 复用该 class 时不生效，
无数据时会留下空框 / 空环。改为通用规则 `.cuckoo-hidden { display: none !important; }`。

### 2. 上下文占用环（`src/ui/harness.html`）

- 位置：`.composer-tools` 容器末尾、增强提示词按钮之后（不是发送按钮上，避免与 30px 按钮的「操作」语义混淆，也不与生成中红色停止态叠加）。
- DOM：`<span id="ctx-ring">` + SVG 双 circle，用 `stroke-dasharray` 表达占比，`r=12`、周长约 75.4。
- `renderCtxRing(context, contextLimit)`：由 `usage` 事件驱动；`contextLimit` 为 0（网页模式）时隐藏，不显示空环。
- 阈值：≥85% danger（与 `compaction.ts` 的 `COMPACTION_THRESHOLD` 对齐）、≥60% warn、其余正常；warn/danger 带呼吸动画，`prefers-reduced-motion` 下关闭。

### 3. 状态栏（3 文件透传）

- `src/ui/shell/partials/statusbar.html`：`#sb-context` 后加 `<span class="sb-label" id="sb-context-cap"></span>`。
- `src/ui/shell/scripts/pages/token.ts`：`onTokenUpdated` 里按 `data.contextLimit` 渲染 `/ N`，为 0 时留空。
- 数据链路：`runtime.ts` / `cuckoo-js-loop.ts` 的 `emit({type:'usage'})` 增加 `contextLimit: budget.inputBudget` → `harness.html` 的 `updateTokenUsage` 透传 → `shell.ts` 的 `pushTokenUsage` 透传 → `shell-preload` 已有通道。

## 验收

- 填入窗口 70000 / 输出 64000，校验条变红，显示「对话历史可用 0.05 万 token」并附「最大输出过大」提示。
- 填入窗口 1048576 / 输出 64000，校验条为蓝色底、无左侧色条，数字加粗，约 97.9 万、无预警。
- 填入窗口 12000 / 输出 3000 且切到 cuckoo-js（或关闭「允许工具调用」），预算约 0.8 万、不误报红色；切回 native + 允许工具时按真实工具占用重算。
- 填入窗口 100000 / 输出 80000，校验条变橙，显示约 1.2 万并附「预算偏紧」。
- 清空窗口值时校验条整体隐藏，不留空框。
- 状态栏显示 `6.54万 / 97.9万`；网页模式（无 contextLimit）只显示 `6.54万`，不出现 `/ 0`。
- 输入框工具组末尾出现占用环；生成中随 usage 更新；<60% 蓝、60~85% 橙、≥85% 红并呼吸。
- 鼠标悬停发送/停止按钮不再弹原生黑框提示。
- typecheck / test / lint / compile 全绿（实测 183 文件 / 1861 用例、lint 0 error）。

## 风险

- 工具占用常量 4495 会随工具增减漂移 → 测试用 `buildOpenAiTools()` 实测值钉住，常量不一致时失败提醒；cuckoo-js / 关闭工具调用按 0 处理。
- `contextLimit` 为新增 payload 字段，旧链路（网页模式）不回传 → token.ts 用 `> 0` 判断，向后兼容。
- 环形比值用「上轮 usage / 输入预算」，两者口径不完全等价（usage 含 completion，预算不含输出）→ 仅作粗略进度提示，`aria-label` 里给出原始数字，不做精确承诺。
