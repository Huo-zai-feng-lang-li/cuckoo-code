# 计划：136 API 窗口并行子代理

## 阶段

1. [x] 需求档案、分支
2. [x] 文件锁 + 写作用域（infra 两个模块 + edit/write/deleteFile）
3. [x] API 子代理运行器（api-transport/subagent.ts）
4. [x] 接线：tool-loop、run-agent、app/subagent、entry、harness stop、api-key.md
5. [x] 单测与全量验证（typecheck/test/lint/compile）
6. [x] 真实 API e2e（并行写 + 只读审计）

## 关键决策

- API 作业与网页子代理共用 running 表、信号量、取消入口，伪负 windowId。
- 文件锁只在主进程内、只包读改写临界区；不做跨进程/worktree。
- 子代理工具白名单物理过滤，不依赖提示词。
- 审计证据来自 git diff，不来自父代理自述。
- API transport 统一走 Electron net.fetch：globalThis.fetch（undici）在部分
  Windows 网络环境下不走系统代理，会直连超时。

## 验证记录

- `npm run typecheck` 通过。
- `npm test`：178 个测试文件、1742 个测试全部通过（新增文件锁、作用域、
  edit 并发、API 子代理循环、runAgents 重叠校验、fetch 回退）。
- `npm run lint`：0 error（仅存量 warning）。
- `npm run compile` 通过，`api.d.ts` / `bootstrap.generated.ts` 已按真源重生成。
- 真实 API e2e（Electron 主进程 + `deepseek-pro` + `https://a2a.ai95.indevs.in/v1`）：
  - `runAgents` 并行两个子代理分别写 `a.txt` / `b.txt`，77 秒内成功，内容正确；
  - 只读子代理通过自动注入的 git diff 准确指出 `base.txt` 第 2 行
    `APPENDED-MARKER-123`，并区分未跟踪文件；
  - e2e 临时脚本已删除，未进入交付。

