---
id: 144
type: fix
title: 全链路文本编码加固
status: done
branch: fix/144-encoding-hardening
created: 2026-12-08
updated: 2026-12-08
---

# 144 全链路文本编码加固

## 背景

143 只修了 `pwsh` 工具的 PowerShell 管道乱码。审计还发现文件、附件、网页三条链路默认按 UTF-8 处理：

- `read` / `readLines` 读 GBK、UTF-16 文件会出 `�`；
- `edit` 按 UTF-8 读再写，编辑 GBK 文件可能把中文写成 `�`；
- `write` 固定写 UTF-8，覆盖 GBK 文件会改变编码；
- 文本附件按 UTF-8 读，GBK 的 `.txt` / `.log` 会乱；
- `web_fetch` 固定按 UTF-8 解，忽略 HTTP charset 和 HTML meta charset；
- `grep` 按字节截断可能切在多字节字符中间，留下 `�`；
- `read` / 附件截断可能切开 emoji 的代理对；
- `read` 没有二进制检测，图片/压缩包会被当文本吐出。

## 目标

- 建立一套统一的文本编码检测与解码工具，文件、附件、网页共用。
- 读取支持：UTF-8（含 BOM）、UTF-16LE/BE（含 BOM）、GBK 回退。
- 二进制内容明确拒绝或返回占位，不再输出整屏乱码。
- `edit` / `write` 不再静默改变文件编码：UTF-8/UTF-16 按原编码和 BOM 写回；GBK/未知编码拒绝编辑并提示先转 UTF-8。
- `web_fetch` 按 BOM → HTTP charset → HTML meta charset → UTF-8/GBK 回退的顺序解码。
- 截断按 UTF-8 字符边界 / Unicode 码点处理，不产生 `�` 或半个 emoji。
- 不引入新的运行时依赖，不增加大文件的全量重复扫描。

## 非目标

- 不自动猜测 Big5、Shift-JIS 等无法可靠区分的中文/日文编码；遇到未知编码明确报错。
- 不改 `pwsh` 管道修复（143 已完成）。
- 不处理历史消息里已经写死的乱码。
- 不改 Agent2API 网关；编码在客户端解决。
- 不改变 `read` 的 50KB 输出上限、2000 行/行宽上限、200MB 文件上限。

## 设计

### 统一解码器

新增 `src/infra/text-encoding.ts`：

- `decodeTextBuffer(buf, options)`：BOM 优先；无 BOM 时先做二进制/UTF-16 启发式，再严格 UTF-8，再 GBK；返回 `{ text, encoding, bom, binary }`。
- `decodeTextFileSync` / `decodeTextFile`：读文件并解码。
- `isBinaryContent`：给网页等字节流做二进制预检；BOM / 无 BOM UTF-16 高置信形态先放行。
- `encodeText(text, encoding, bom)`：仅支持 UTF-8 / UTF-16LE / UTF-16BE；GBK 等编码拒绝写回。
- `truncateCodePoints` / `truncateUtf8Bytes`：安全截断。

### 文件工具

- `read` / `readLines`：用 `decodeTextFileSync`；二进制直接 `ToolResult.error`，文案提示用 shell 或专用工具。
- `edit`：
  - 读取后检查 `encoding`；只允许 UTF-8/UTF-16。
  - 写回时按原 encoding + BOM 编码，不改变原文件格式。
  - GBK/未知编码返回明确错误，不写入。
- `write`：
  - 新建文件写 UTF-8。
  - 覆盖已有文件时先检测原编码；UTF-8/UTF-16 按原编码写回；GBK/未知/二进制拒绝覆盖。

### 附件与网页

- `attachments.readTextAttachment`：统一解码；二进制返回占位；截断用码点安全函数。
- `web_fetch`：解析 `Content-Type` charset；没有时从 HTML 前 4KB 找 `<meta charset>` / `http-equiv`（属性顺序、单双引号可混用）；再回退统一解码器。二进制响应返回错误；带 BOM 但实际为二进制的响应也拒绝。
- `web_fetch` 输出截断先给 header/footer 留预算；header 使总长超限时也会标记截断，且只出现一个 footer。
- `web_fetch` 512KB 字节上限切在字符中间时，先裁完整 UTF-8 字符边界；GBK 等双字节编码再用非致命解码兜底，不因截断误报“二进制/未知编码”。

### 截断

- `grep.previewLine` 用 `truncateUtf8Bytes`，回退到完整字符边界。
- `read.truncateLine` 和附件截断用 `truncateCodePoints`。

## 验收

- GBK 文本文件 `read` / `readLines` 显示正确中文。
- UTF-16LE/BE（带 BOM）文本文件正确读取。
- 二进制文件 `read` 返回明确错误，不输出乱码。
- GBK 文件 `edit` / `write` 被拒绝且文件字节不变；UTF-8/UTF-16 编辑后编码和 BOM 不变。
- GBK 文本附件正确显示；二进制附件返回占位。
- GBK 网页按 header/meta charset 正确解码；无 charset 的 UTF-8 网页保持正确。
- `grep` 长中文/emoji 行截断不出现 `�`。
- 现有测试全绿；typecheck / lint / compile 通过。
- 1MB UTF-8 文件读取耗时与改动前同一量级，无明显回退。

## 验证记录

- 定向测试：`text-encoding` 10、`ReadTool` 18、`ReadLinesTool` 8、`EditTool` 12、`WriteTool` 10、`WebFetchTool` 18、`GrepToolNew` 17、`attachments` 10，共 103 个用例通过。
- 全量测试：181 个测试文件、1829 个用例通过。
- `npm run typecheck` 通过；`npm run lint` 0 error / 75 warning（均为既有 warning）；`npm run compile` 通过并同步 `src/tools/api.d.ts`。
- 1MB 级临时基准：`decodeTextBuffer` UTF-8 约 23.4ms/op（`Buffer.toString` 10.34ms/op），ASCII 约 1.47ms/op（`Buffer.toString` 1.66ms/op），GBK 约 7.63ms/op；`truncateUtf8Bytes` 约 6.54ms/op。UTF-8 检测多一次严格校验，读取 1MB 文件增加约 10ms 量级，未发现数量级回退。

## 风险

- 编码检测是启发式：GBK 回退可能把某些其他编码误判为 GBK。读取场景只影响显示；编辑场景只允许 UTF-8/UTF-16，GBK 直接拒绝，避免写坏文件。
- UTF-16 无 BOM 且非 ASCII 的文件可能被判定为二进制；这是有意的保守策略，提示用户转 UTF-8。
- `write` 对已有 GBK 文件从“静默写 UTF-8”改为“拒绝覆盖”，属于行为变化，但避免编码被悄悄改掉。
