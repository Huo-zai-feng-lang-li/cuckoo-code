# API 自动上下文摘要 + 最大输出/模型元数据回填 - 对抗性代码审计报告

## 1. 门禁裁决

- **裁决结果**：🛑 **REJECT**（自动摘要功能存在功能性缺陷，与需求 140 验收标准直接冲突）
- **审计范围**：工作区未提交改动（暂存区为空，按 skill 规程回退）| 涉及 13 个已跟踪文件 (+479/-72) + 3 个未跟踪新文件
- **裁决理由**：`planCompaction` 的摘要收益估算把 `SUMMARY_OUTPUT_TOKENS=16000` 当作"摘要后固定占用"，导致 (a) 历史 < ~16K tokens 时自动摘要**永不触发**；(b) 触发时 `while` 循环把最近轮吞到**只剩 1 轮**，违反需求 140 "最近至少 6 轮且不少于预算 20% 保留原文"。测试仅断言 `recentTurns >= 1`，未覆盖该需求，故全绿但功能不达标。

> **门禁标准**：🛑 REJECT = 存在 🔴 严重缺陷；⚠️ CONDITIONAL PASS = 仅 🟡；✅ PASS = 仅 🟢 或无异常。

## 2. 改动链路与闭环核验

- **核心改动摘要**：
  1. 需求 137：`maxOutputTokens` 上限 32768→64000；`client.ts` 默认超时 600000→1800000ms；`finish_reason==='length'` 发 notice。
  2. 需求 139：`harness-api-models` 返回 `modelMeta`；`ui-prefs.ts` 新增 `lastUsed` 继承（剥离 Key）；默认 960000/64000/150。
  3. 需求 140：新增 `src/api-transport/compaction.ts`；`runtime.ts` 每轮请求前 `maybeCompactContext`；多前导 system 保留改造。
  4. UI：`harness.html` 新增 `focusComposer()` 修复 Ctrl+N 后输入框不聚焦。
- **两端闭环取证**：
  - 起点（触发）：`src/api-transport/runtime.ts:814` `await maybeCompactContext(...)` — **已核实**
  - 终点（落盘/呈现）：`src/api-transport/runtime.ts:213-214` `state.messages = [...baseSystems, summaryMessage, ...plan.recentMessages]; persist(ctx, state)` — **已核实**
  - **闭环判定：断链**。终点落盘路径存在，但规划函数 `planCompaction` 的产出不满足需求约束（见问题 #1）。
  - Untracked 漏提风险：**存在** — `src/api-transport/compaction.ts`（核心源码）、`test/api-transport/compaction.test.js` 未 `git add`，提交后引用断链（`runtime.ts:21` import 会失败）。

## 3. 缺陷与风险取证清单

### [🔴 严重] 摘要收益估算把 16000 当常量，导致小历史永不触发、触发时吞掉最近轮次

- **定位**：`src/api-transport/compaction.ts:107`、`110-118`
- **事实证据**（用 `out/` 编译产物实测）：
  ```
  20轮 total=19425 => 触发 old=19 recent=1   (需求要求 recent>=6)
  30轮 total=29145 => 触发 old=29 recent=1
  60轮 total=58305 => 触发 old=59 recent=1
  100轮 total=97185 => 触发 old=99 recent=1

  20轮 total=14625 => 不触发(null)
   初始 recentStart=14（应保留6轮）
   oldTokens=10228, projected(total-old+16000)=20397, target=5324
   while 循环把 recentStart 推到 19 => recent 只剩 1 轮
   projected 最终=16737 >= total*0.95(13893) => 判定收益不足 => return null
  ```
- **缺陷推演**：
  - 第 107 行 `projected = totalTokens - oldTokens + SUMMARY_OUTPUT_TOKENS`，`SUMMARY_OUTPUT_TOKENS=16000` 是模型输出的**最大**上限（`maxOutputTokens`），不是摘要文本的实际规模（真实摘要通常 1–3K tokens）。
  - 当历史总量 < 16000 时，`projected` 恒大于 `totalTokens` → 第 118 行 `projected >= totalTokens*0.95` 判定为真 → **直接 return null，永不摘要**。默认上下文 960000、真实长任务早期历史正落在此区间。
  - 当历史 > 16000 时，第 110-117 行 `while (projected > target ...)` 因 `projected` 虚高而持续前移 `recentStart`，直到只剩最后 1 轮（`recentStart < turns.length - 1` 是唯一下限）。第 98-102 行 `MIN_RECENT_RATIO` 的 20% 保底在后续 while 中被完全覆盖，形同虚设。
- **潜在危害**：自动摘要要么不工作（用户以为开了却没效果），要么把用户最近 6 轮上下文摘要掉（丢失当前任务焦点，模型答非所问）。与需求 140 三条验收标准全部冲突。
- **修复方案**：（已实施，见第 6 节）
- **信心评分**：10 / 10（已用编译产物实测复现，非文本推测）

## 6. 修复记录

### 🔴 #1 已修复

- **`src/api-transport/compaction.ts`**：
  - 新增 `const SUMMARY_EXPECTED_TOKENS = 2500`（摘要文本实际预期规模），与 `SUMMARY_OUTPUT_TOKENS = 16000`（请求 max_tokens 上限）分离。
  - `projected` 计算由 `+ SUMMARY_OUTPUT_TOKENS` 改为 `+ SUMMARY_EXPECTED_TOKENS`（2 处）。
  - `while` 循环下限由 `recentStart < turns.length - 1` 改为 `recentStart < turns.length - keepTurns`，守卫"最近至少 6 轮"需求。
- **测试**：
  - `test/api-transport/compaction.test.js` 新增 2 条：过阈值必触发、保留 ≥6 轮（4 组参数）。
  - `test/api-transport/runtime.test.js:505` 旧断言 `assert.equal(..., 5, '最近 5 轮')` 固化的是错误行为，改为 `assert.ok(keptUsers >= 6)`。
- **测试有效性反证**：用旧逻辑等价实现跑新断言，**5 条全部失败**；修复后全过。
- **修复后实测**（8 组场景）：过阈值必触发、`recentTurns` 全部 ≥6、大窗口仍保留 40 轮无倒退。
- **验证**：`typecheck` ✓ / `npm test` **1764 用例全过** / `lint` 0 error / `compile` ✓

### 🟡 #2 已证伪，不修

见第 3 节「已证伪」条目：8K 窗口实测不超窗，且 length 截断已有用户提示。

### 🟡 #3 未处理（需用户决定）

`compaction.ts` 仍是未跟踪文件。提交前需 `git add`，否则 `git commit -a` 会漏提导致 import 崩。

### [🟡 中等] ~~8K 小窗口下 transcriptBudget 保底压过窗口，摘要请求输入超限~~ 【已证伪，不是 bug】

- **定位**：`src/api-transport/compaction.ts:209`、`src/api-transport/runtime.ts:240`
- **证伪过程（实测）**：8K 窗口下 `buildSummaryMessages` 产出的请求实测 **3786 tokens**，加 `summaryOutput=2048` 共 **5834 < 8192**，**不超窗**。原报告"输入超限"结论来自推演而非实测，**不成立**。
- **剩余问题**：`prompt 要求 3000 字（≈3600 tokens）> 输出上限 2048 tokens`，摘要可能被截断——但 `runtime.ts:259` **已经**在 `finishReason==='length'` 时向用户提示"摘要达到输出上限，可能不完整"，**不是静默接受**。属设计瑕疵（质量可能不足）而非 bug，本次**不修**。
- **信心评分**：9 / 10

### [🟡 中等] 未跟踪的核心源码文件有漏提交风险

- **定位**：`git status` — `?? src/api-transport/compaction.ts`、`?? test/api-transport/compaction.test.js`
- **事实证据**：`src/api-transport/runtime.ts:21` 已 `import { ... } from './compaction.js'`，但 `compaction.ts` 未 `git add`。若此时直接 `git commit -a`（不含 untracked），提交后 `compaction.js` 不存在 → 主进程加载即崩（与历史 `sharp` 事故同类）。
- **修复方案**：提交前 `git add src/api-transport/compaction.ts test/api-transport/compaction.test.js`，并核对 `git status` 无遗漏源码。
- **信心评分**：10 / 10

### [🟢 轻微] 需求 138 未登记进 INDEX（frontmatter 分隔符错误）

- **定位**：`docs/requirements/138-api-context-policy.md:1`（以 `***` 开头而非 `---`）
- **事实证据**：`scripts/build-docs-index.mjs:13` 正则 `^---\r?\n`，`***` 不匹配 → 该文件被跳过；`docs/requirements/INDEX.md` 末尾确实只有 137/139/140。
- **修复方案**：把 138 的 frontmatter 改为标准 `---`，跑 `npm run docs:index`。
- **信心评分**：10 / 10

### [🟢 轻微] 需求文档内部矛盾（138/139 说"不做/默认关自动压缩"，140 实际默认开）

- **定位**：`docs/requirements/138-api-context-policy.md:48`、`:179`；`docs/requirements/139-api-model-meta-autofill.md:31`
- **事实证据**：`ui-prefs.ts` `DEFAULTS.autoCompact = true`，而 138 第 179 行写"P2 自动压缩（兜底，默认关闭）"、139 第 31 行"不做自动压缩 / 摘要（P2，默认关）"。文档演化未同步。
- **修复方案**：更新 138/139 相关段落，与 140 实际实现对齐。
- **信心评分**：10 / 10

## 4. 五维核查矩阵回执

- [x] **架构契约与安全红线**：Key 泄漏路径已取证核查（`setApiConnection` 写 `apiKey:''`、`normApiTransport` 强制清空、`redactPrefsForRenderer` 脱敏三条路径均已核实），**未发现 Key 泄漏**；生成物未手改（`harness.html` 是静态源文件，非 `shell.html` 生成物）。
- [x] **端到端功能闭环**：见问题 #1 —— **断链**（`planCompaction` 产出不满足需求约束）。
- [x] **对抗性 Bug 与并发安全**：
  - Q1「关闭 autoCompact 后是否无裁剪」→ **证伪，不成立**：`runtime.ts:816` `trimHistory(st, budget.inputBudget)` 无条件每轮执行。
  - Q2「摘要丢最新用户消息」→ **主路径不成立**：`sendApiMessage:698-707` 先 abort 旧 turn 并串行化，`splitTurns` 切点恒在 user 边界。`installCompactionSummary` 覆盖式重建在串行前提下安全。
  - 孤儿 tool 消息：`splitTurns` 按轮切片，`assistant(tool_calls)` 与 `tool` 恒在同一 turn（`context.ts:113-125`），**不会产生**。
- [x] **性能与代码复杂度**：`planCompaction` 每次模型请求前调用，内含多次 `tokensOf` 全量遍历 + `splitTurns` 全量切分。在 `MAX_HISTORY_MESSAGES=500` 条上限下开销可控，**未见明显退化**。圈复杂度 `planCompaction` 经估算约 8（含 2 个 while），在 <9 门禁内。
- [x] **领域专项**：
  - **专项 A（AI Agent 运行时）**：可见历史 vs 实际上下文一致（`mergeSummaryIntoSystem` 请求前合并且不改变持久化结构）；流式终态收敛未受本次改动影响；多会话按 `stateKey(ctx, sessionId)` 隔离 — **未见串扰**。忙态准入：`sendApiMessage` 串行化有效。
  - **专项 B（前端状态机）**：`harness.html` `focusComposer()` 用 `getClientRects().length` 判可见，`display:none` 时返回空集（正确）；`focusComposerTries` 模块级计数在成功后 `=0` 重置，无永久耗尽风险 — 逻辑成立，**未真机验证**。
  - **专项 C（存储）**：`persist` 原子性沿用既有实现，本次未改。

## 5. 审计方法说明

- 两个子代理派发因任务过大耗尽轮次（无实质产出），按 subagent-dispatch 协议**重发窄化任务**后取得结论，主代理逐条复核。
- 关键结论均以 `out/` 编译产物实际执行 `planCompaction` 复现，非纯文本推测。
- **未做**：真机 `npm start` 验证摘要实际触发与 UI 提示；8K 模型真实端到端。