---
id: 143
type: fix
title: PowerShell 管道输出 UTF-8 乱码
status: done
branch: fix/143-pwsh-utf8-console
created: 2026-12-08
updated: 2026-12-08
---

# 143 PowerShell 管道输出 UTF-8 乱码

## 背景

API 模式下，`pwsh` 工具执行：

```powershell
npx vitest run test/api-transport/compaction.test.js test/api-transport/runtime.test.js 2>&1 | Select-Object -Last 12
```

回填给模型的 tool 结果出现两类乱码：

- `✔` 变成 `�?`，ANSI 的 `ESC` 被吞掉，只剩 `[39m`；
- 中文变成 `鏃舵彁绀鸿緭鍑鸿鎴姒` 这类 UTF-8 被 GBK 解码后的字符。

Agent2API 的请求日志只是如实记录客户端发来的内容，乱码在进入网关前已经产生。

## 根因

Windows PowerShell 5.1 在把原生命令（`node` / `npm` / `npx` 等）的 stdout 接入 PowerShell 管道时，会按 `[Console]::OutputEncoding` 解码。中文 Windows 默认是 GBK（cp936），而 Node 工具输出是 UTF-8：

1. UTF-8 字节被按 GBK 解码，中文变成 `鏃舵...`；
2. `✔` 的第三个字节 `0x94` 与后续 ANSI `ESC` 组成非法 GBK 序列，被替换成 `?`，`ESC` 被吞，剩下的 `[39m` 无法再被 `stripAnsi` 识别；
3. PowerShell 再把乱码字符串按 GBK 写回 stdout，`decodeOutput` 只能按 GBK 解出乱码。

不带管道时 PowerShell 直接透传原生命令字节，所以同一命令去掉 `| Select-Object` 反而正常。

## 目标

- `pwsh` 工具执行 PowerShell 脚本前，强制控制台输入/输出编码为 UTF-8。
- 管道中的中文、`✔` 等非 ASCII 字符不再被 GBK 误解码。
- ANSI 转义序列保持完整，继续由 `stripAnsi` 剥离。
- 不影响非 Windows 环境（`pwsh` 工具本身调用 `powershell`，仅 Windows 可用）。

## 非目标

- 不修改 Agent2API 网关；它只是转发客户端内容。
- 不重写 `decodeOutput` 的 UTF-8/GBK 回退策略。
- 不处理历史消息中已经写死的乱码。
- 不改变 `Get-Content -Encoding UTF8` 的既有修正逻辑。

## 设计

`src/tools/impl/pwsh.ts` 增加统一前缀：

```powershell
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);
```

在 `PwshTool.execute` 中把用户命令拼到前缀之后，再交给 `runCaptured('powershell', ['-NoProfile', '-Command', script])`。

- `[Console]::OutputEncoding` 决定 PowerShell 读取原生命令 stdout、以及写自己的控制台输出时使用的编码；
- 不修改 `$OutputEncoding`，避免顺带改变 PowerShell 写给原生命令的输入编码；
- `UTF8Encoding($false)` 不写 BOM，避免污染文本输出。

## 验收

- `node` 原生命令输出 `✔ 中文` 经 `2>&1 | Select-Object -Last 5` 后，`pwsh` 工具返回 `✔ 中文`。
- 带 ANSI 的 UTF-8 输出经工具返回后不含 `ESC` / `[39m`。
- `npx vitest ... 2>&1 | Select-Object -Last 12` 不再出现 `�?`、`鏃舵`。
- `buildPwshScript` 单测断言前缀存在且原命令完整保留。
- Windows 集成测试通过；非 Windows 跳过。
- typecheck / 全量测试 / lint / compile 全绿。

## 风险

- 只会影响“只输出 GBK 的旧式 Windows 工具 + PowerShell 管道”这一组合：前缀会把它的 GBK 字节按 UTF-8 解码，可能变成 `�`。无管道命令不经过这层解码，实测仍由 `decodeOutput` 的 GBK 回退正确处理。
- 当前主要使用场景是 Node/npm/git 等 UTF-8 工具，不受影响。
- 如果用户在命令里自行改写 `[Console]::OutputEncoding`，以用户命令为准，前缀不保证最终编码。
