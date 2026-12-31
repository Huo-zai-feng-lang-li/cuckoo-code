---
id: 147
type: feature
title: API 会话标题提前生成
status: done
branch: feat/147-api-title-earlier
created: 2026-12-10
updated: 2026-12-10
---

# 147 API 会话标题提前生成

## 背景与问题

需求 146 引入的模型总结标题（≤12 字）只在**整轮最终回复后**触发（`runtime.ts` 的 `maybeAutoSessionTitle`），触发点位于「无工具调用的收尾分支」。真实场景下：

- 带工具的长任务（读文件、跑命令、多轮工具调用）可能持续数分钟，此时会话列表一直停在 `deriveSessionTitle()` 截出的首条提问原文（≤60 字），标题迟迟不更新。
- 用户在这段时间打开会话列表，看到的是冗长原文而非精简标题，误以为"标题没做"。

标题本身是后台异步请求（512 token、30s 超时、失败静默），**提前触发不增加主对话延迟**；真正的问题只是"计时起点太晚"。

## 方案

### A. 提前到「首个有正文的 assistant 文本」

- `maybeAutoSessionTitle` 增加可选参数，区分**弱触发（early）**与**强触发（final）**：
  - **weak/early**：工具轮中间已有可见 assistant 文本时立即触发，让长任务尽早拿到标题。
  - **final**：整轮收尾时再触发一次，用完整首轮问答校正。
- 触发来源优先取 `firstVisibleUserText` + `latestAssistantText`，与现有实现一致；early 阶段暂无 assistant 落库时用当前流式文本，避免必须等消息入库。

### B. 并发防护：从单布尔改为「每会话递增 token」

现状 `titlePending: boolean` 只能防同一会话同时两次请求，无法处理 early + final 两段式（early 未回来时 final 会被 `titlePending` 挡掉，或 early 晚到覆盖 final）。

改为 `titleSeq: number`：
- 每次发起请求 `++titleSeq`，回调时校验 `seq === st.titleSeq` 才写回，旧结果直接丢弃。
- `titlePending` **已移除**：`titleStage`（none/early/final）+ `titleSeq` 已完整表达「是否还需生成」与「结果是否过期」，
  布尔标志不再需要，删掉避免两份状态不同步。（实现见 `maybeAutoSessionTitle` 注释 L232-233。）

### C. ~~短消息跳过模型总结~~（未采纳，已从方案中删除）

~~首条用户文本足够短且无换行（≤ 20 字）时跳过模型请求。~~
**未实现**：该规则会把「你好啊」「帮我改标题」这类短消息也跳过，而现有 6 条标题测试正是用短句
（3~18 字）驱动的——采纳会与既有行为/测试冲突，实测收益（省一次 512 token 请求）远小于代价。
保留现状：任何长度的首条消息都照常触发一次标题总结。

### D. 触发点

- native：工具轮中间轮 `lastText` 有值时，在 push assistant 消息后调用 early 触发。
- cuckoo-js：`runCuckooJsTurn` 内部中间轮同理；收尾沿用 final。
- `nameConversation`（manual）仍为最高优先级，任何自动标题不得覆盖（现有逻辑不变）。

## 影响面

- `src/api-transport/runtime.ts`：`SessionState` 增加 `titleSeq`；`maybeAutoSessionTitle` 重写；两处触发点调整。
- `src/api-transport/cuckoo-js-loop.ts`：如中间轮已有可见文本，透出触发钩子（优先不改该文件，由 runtime 在 `runCuckooJsTurn` 返回前不介入；若必须改，控制在 hooks 内）。
- `test/api-transport/runtime.test.js`：补充早触发、final 覆盖、并发乱序丢弃用例。
- 纯内部行为，不改 UI/事件协议；`api-session-title` 事件保持不变。

## 验收

- 长任务（首轮含工具调用）在**第一个 assistant 文本出现后**即更新标题，不必等整轮结束。
- 整轮结束后 final 触发可校正标题（early 成功后仍会校正一次，见 2026-12-10 修复）；乱序返回时旧 early 结果不覆盖新 final。
- `nameConversation` 设置过的标题不被自动标题覆盖。
- 标题请求失败/超时不影响主对话，不产生未捕获异常。
- typecheck / 全量测试 / lint / compile 全绿。
