'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { EditTool } from '../../src/tools/impl/edit.js';
import { __resetFileLocksForTest } from '../../src/infra/file-lock.js';

test('两个 edit 并发改同一文件不丢改动（读改写被文件锁串行）', async () => {
  __resetFileLocksForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-edit-lock-'));
  const file = path.join(dir, 'shared.txt');
  fs.writeFileSync(file, 'START\n', 'utf-8');

  const tool = new EditTool();
  const [a, b] = await Promise.all([
    tool.execute({
      filePath: 'shared.txt',
      oldString: 'START',
      newString: 'START\nA-MARKER',
      projectDir: dir,
    }),
    tool.execute({
      filePath: 'shared.txt',
      oldString: 'START',
      newString: 'START\nB-MARKER',
      projectDir: dir,
    }),
  ]);

  assert.equal(a.success, true, String(a.error));
  assert.equal(b.success, true, String(b.error));
  const content = fs.readFileSync(file, 'utf-8');
  assert.ok(content.includes('A-MARKER'), 'A 的改动不应被静默覆盖: ' + JSON.stringify(content));
  assert.ok(content.includes('B-MARKER'), 'B 的改动不应被静默覆盖: ' + JSON.stringify(content));
});
