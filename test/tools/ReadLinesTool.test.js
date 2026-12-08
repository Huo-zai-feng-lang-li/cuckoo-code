'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ReadLinesTool } from '../../src/tools/impl/read-lines.js';

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-readlines-'));
}

test('ReadLinesTool 返回结构化行', async () => {
  const dir = makeTmp();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, ['line1', 'line2', 'line3'].join('\n'), 'utf8');

  const tool = new ReadLinesTool();
  const r = await tool.execute({ filePath: file });

  assert.strictEqual(r.success, true);
  assert.strictEqual(r.data.totalLines, 3);
  assert.strictEqual(r.data.offset, 1);
  assert.strictEqual(r.data.lines.length, 3);
  assert.deepStrictEqual(r.data.lines.map(l => l.number), [1, 2, 3]);
  assert.deepStrictEqual(r.data.lines.map(l => l.text), ['line1', 'line2', 'line3']);
});

test('ReadLinesTool offset/limit 分段', async () => {
  const dir = makeTmp();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, ['a', 'b', 'c', 'd', ''].join('\n'), 'utf8');

  const tool = new ReadLinesTool();
  const r = await tool.execute({ filePath: file, offset: 2, limit: 2 });

  assert.strictEqual(r.success, true);
  assert.strictEqual(r.data.totalLines, 5);
  assert.strictEqual(r.data.offset, 2);
  assert.strictEqual(r.data.lines.length, 2);
  assert.deepStrictEqual(r.data.lines.map(l => l.text), ['b', 'c']);
  assert.deepStrictEqual(r.data.lines.map(l => l.number), [2, 3]);
});

test('ReadLinesTool 文件不存在', async () => {
  const tool = new ReadLinesTool();
  const r = await tool.execute({ filePath: path.join(os.tmpdir(), 'nonexistent-xyz.txt') });
  assert.strictEqual(r.success, false);
  assert.match(r.error, /文件不存在/);
});

test('ReadLinesTool 相对路径 + projectDir', async () => {
  const dir = makeTmp();
  fs.writeFileSync(path.join(dir, 'rel.txt'), ['x', 'y', ''].join('\n'), 'utf8');

  const tool = new ReadLinesTool();
  const r = await tool.execute({ filePath: 'rel.txt', projectDir: dir });

  assert.strictEqual(r.success, true);
  assert.strictEqual(r.data.lines.length, 3);
  assert.deepStrictEqual(r.data.lines.map(l => l.text), ['x', 'y', '']);
});

test('ReadLinesTool offset 越界', async () => {
  const dir = makeTmp();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'only one line', 'utf8');

  const tool = new ReadLinesTool();
  const r = await tool.execute({ filePath: file, offset: 99 });
  assert.strictEqual(r.success, false);
  assert.match(r.error, /out of range/);
});

test('ReadLinesTool 读取 UTF-16LE BOM 中文', async () => {
  const dir = makeTmp();
  const file = path.join(dir, 'utf16.txt');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文\n第二行', 'utf16le')]));

  const tool = new ReadLinesTool();
  const r = await tool.execute({ filePath: file });
  assert.strictEqual(r.success, true);
  assert.strictEqual(r.data.lines[0].text, '中文');
  assert.strictEqual(r.data.lines[1].text, '第二行');
});

test('ReadLinesTool 拒绝二进制文件', async () => {
  const dir = makeTmp();
  const file = path.join(dir, 'a.png');
  fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));

  const tool = new ReadLinesTool();
  const r = await tool.execute({ filePath: file });
  assert.strictEqual(r.success, false);
  assert.match(r.error, /二进制|未知编码/);
});

test('ReadLinesTool 读取 GBK 中文', async () => {
  const dir = makeTmp();
  const file = path.join(dir, 'gbk.txt');
  fs.writeFileSync(file, Buffer.from([0xd6, 0xd0, 0xce, 0xc4])); // 中文

  const tool = new ReadLinesTool();
  const r = await tool.execute({ filePath: file });
  assert.strictEqual(r.success, true);
  assert.deepStrictEqual(r.data.lines.map(l => l.text), ['中文']);
});

