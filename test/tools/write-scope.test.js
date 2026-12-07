'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { WriteTool } from '../../src/tools/impl/write.js';
import { normalizeWriteScope } from '../../src/infra/agent-scope.js';

test('write 在子代理作用域外拒绝落盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-write-'));
  const tool = new WriteTool();
  const scope = normalizeWriteScope(dir, ['src/ok.ts']);

  const blocked = await tool.execute({
    filePath: 'src/other.ts',
    content: 'x',
    projectDir: dir,
    __agentWriteScope: scope,
  });
  assert.equal(blocked.success, false);
  assert.match(String(blocked.error), /越界写入/);
  assert.equal(fs.existsSync(path.join(dir, 'src', 'other.ts')), false);

  const ok = await tool.execute({
    filePath: 'src/ok.ts',
    content: 'export const ok = 1;\n',
    projectDir: dir,
    __agentWriteScope: scope,
  });
  assert.equal(ok.success, true);
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'ok.ts'), 'utf-8'), 'export const ok = 1;\n');
});

test('write 未声明作用域时保持旧行为', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-write-free-'));
  const tool = new WriteTool();
  const r = await tool.execute({ filePath: 'any.ts', content: 'x', projectDir: dir });
  assert.equal(r.success, true);
  assert.equal(fs.existsSync(path.join(dir, 'any.ts')), true);
});
