'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import { PwshTool, DANGEROUS_PWSH_CMDS, buildPwshScript } from '../../src/tools/impl/pwsh.js';

test('DANGEROUS_PWSH_CMDS 定义完整', () => {
  assert.ok(Array.isArray(DANGEROUS_PWSH_CMDS));
  assert.ok(DANGEROUS_PWSH_CMDS.length >= 13);
});

test('PwshTool 危险命令拒绝', async () => {
  const tool = new PwshTool();
  const cmds = [
    'rm -rf /',
    'format C:',
    'Stop-Computer',
    'Restart-Computer',
    'Clear-Disk',
  ];
  for (const cmd of cmds) {
    const r = await tool.execute({ command: cmd, description: 'test' });
    assert.strictEqual(r.success, false);
    assert.match(r.error, /安全策略拒绝/);
  }
});

test('PwshTool 空命令拒绝', async () => {
  const tool = new PwshTool();
  const r = await tool.execute({ command: '', description: 'test' });
  assert.strictEqual(r.success, false);
  assert.match(r.error, /invalid command/);
});

test('PwshTool 空描述不拒绝', async () => {
  const tool = new PwshTool();
  const r = await tool.execute({ command: 'Write-Output hi', description: '' });
  assert.strictEqual(r.success, true);
});

test('buildPwshScript 前置 UTF-8 控制台设置并保留原命令', () => {
  const script = buildPwshScript("Write-Output '✔ 中文' | Select-Object -Last 5");
  assert.match(script, /\[Console\]::OutputEncoding/);
  assert.ok(script.endsWith("Write-Output '✔ 中文' | Select-Object -Last 5"));
});

test.skipIf(process.platform !== 'win32')('PwshTool 管道输出保持 UTF-8 中文并清理 ANSI', async () => {
  const tool = new PwshTool();
  const command = `& node -e "process.stdout.write('\\u001b[32m✔ 中文\\u001b[39m')" 2>&1 | Select-Object -Last 5`;
  const r = await tool.execute({
    command,
    description: '编码回归',
    workdir: process.cwd(),
    timeoutMs: 15000,
  });
  assert.strictEqual(r.success, true);
  assert.match(String(r.data), /✔ 中文/);
  assert.ok(!String(r.data).includes('\x1b'));
  assert.doesNotMatch(String(r.data), /\[39m/);
});

