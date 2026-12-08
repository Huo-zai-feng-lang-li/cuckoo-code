# 第二轮审计补充（工作区全量复查）

## 已修复：摘要成功路径缺 signal.aborted 检查

- **缺陷**：`maybeCompactContext` 的 catch 分支有 `if (signal.aborted) return false`，成功路径没有。
- **可达路径（已取证）**：`client.ts:421-424` 在 `finish_reason` 到达后 1.2s 主动 `reader.cancel()`；用户在此期间点停止 → `client.ts:251` 只在「catch 到 err」时才判断 abort，而 cancel 让 `read()` 返回 `{done:true}` → `once()` **正常返回** → 摘要仍会 `installCompactionSummary` 落盘，把用户已放弃的历史悄悄改掉。
- **修复**：`runtime.ts` 在 `await streamChat(...)` 之后、构造 text 之前加 `if (signal.aborted) return false;`
- **测试**：新增「摘要请求期间用户点停止：拿到结果也不得落盘」，通过挂起摘要请求 + 外部 `stopApiSession` 复现真实竞态。
- **反证**：禁用该行 → 测试立即失败；恢复 → 全过。

## 已排除的虚警（实测证伪）

| 怀疑 | 实测结果 |
|---|---|
| `ensureSystemMessage` 摘要分支无限 unshift | 不成立：第二次调用走 systemKey 早退，3 次调用稳定 2 条 |
| `compaction.ts` 与 `bridge/compaction.ts` 同名冲突 | 不成立：相对路径各自解析 |
| 截断/导入历史未清摘要 | 已清：`:435`/`:472` 均过滤 isSummaryMessage |
| 边界：空消息/仅 system/预算 0/负数/NaN | 全部安全返回 null |

## 已知限制（非 bug）

- `trimMessagesToBudget` 无条件保留所有前导 system：默认 960000 配置无风险；仅 8K 窗口 + 8000 字符系统提示词理论可超预算（原始实现同样有此问题，非本次引入）。
- `harness.html:7144` 注释「用户手改后仍以输入框为准」与实现不符（实际点击选模型时会覆盖，行为正确，注释误导后人）。
- `compaction.ts` / `compaction.test.js` / `api-task-notification.test.js` 已 `git add`（index 为 `A`），不再有漏提风险。

## 验证

typecheck ✓ / `npm test` **1776 用例全过** / lint 0 error / compile ✓

第三轮复核（2026-12-08）：定向 41/41；全量 **1783/1783**；typecheck / lint / compile ✓；`runtime.ts`、`runtime.test.js` 已 stage。