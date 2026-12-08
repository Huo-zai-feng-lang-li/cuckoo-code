'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEditArgs, formatEditOutput, formatDryRunOutput, EditTool } from '../../src/tools/impl/edit.js';
import { decodeTextBuffer } from '../../src/infra/text-encoding.js';

test('parseEditArgs 正常', () => {
  assert.deepStrictEqual(parseEditArgs('a.txt', 'old', 'new', false), { filePath: 'a.txt', oldString: 'old', newString: 'new', replaceAll: false, dryRun: false });
  assert.deepStrictEqual(parseEditArgs('a.txt', 'old', 'new', true), { filePath: 'a.txt', oldString: 'old', newString: 'new', replaceAll: true, dryRun: false });
  assert.deepStrictEqual(parseEditArgs('a.txt', 'old', 'new', true, true), { filePath: 'a.txt', oldString: 'old', newString: 'new', replaceAll: true, dryRun: true });
  assert.deepStrictEqual(parseEditArgs('a.txt', 'old', 'new', false, false), { filePath: 'a.txt', oldString: 'old', newString: 'new', replaceAll: false, dryRun: false });
  // dryRun 参数缺失或非 true 时统一为 false（老版本兼容）
  assert.deepStrictEqual(parseEditArgs('a.txt', 'old', 'new', false, undefined), { filePath: 'a.txt', oldString: 'old', newString: 'new', replaceAll: false, dryRun: false });
  assert.deepStrictEqual(parseEditArgs('a.txt', 'old', 'new', false, 1), { filePath: 'a.txt', oldString: 'old', newString: 'new', replaceAll: false, dryRun: false });
});

test('parseEditArgs 空 filePath', () => {
  assert.throws(() => parseEditArgs('', 'o', 'n', false), /filePath must be a non-empty string/);
});

test('parseEditArgs 空 oldString', () => {
  assert.throws(() => parseEditArgs('a.txt', '', 'n', false), /oldString must be a non-empty string/);
  assert.throws(() => parseEditArgs('a.txt', null, 'n', false), /oldString must be a non-empty string/);
});

test('parseEditArgs newString 非字符串', () => {
  assert.throws(() => parseEditArgs('a.txt', 'o', 123, false), /newString must be a string/);
});

test('parseEditArgs old === new 抛错', () => {
  assert.throws(() => parseEditArgs('a.txt', 'same', 'same', false), /oldString and newString must differ/);
});

test('formatEditOutput 唯一/全部替换', () => {
  assert.match(formatEditOutput('a.txt', false), /updated successfully/);
  assert.match(formatEditOutput('a.txt', false), /Replaced 1 occurrence/);
  assert.match(formatEditOutput('a.txt', true, 3), /Replaced 3 occurrences/);
  // 省略 occurrences 时默认为 1
  assert.match(formatEditOutput('a.txt', true), /Replaced 1 occurrence/);
  // 单数/复数
  assert.match(formatEditOutput('a.txt', true, 2), /Replaced 2 occurrences/);
});

test('formatDryRunOutput 预览', () => {
  assert.match(formatDryRunOutput('a.txt', 'x', 'y', 1, false), /DRY-RUN/);
  assert.match(formatDryRunOutput('a.txt', 'x', 'y', 1, false), /将替换 1 处/);
  assert.match(formatDryRunOutput('a.txt', 'x', 'y', 3, true), /将全部替换 3 处/);
  // 非 replaceAll 时始终显示将替换 1 处，即使 occurrences 大于 1
  assert.match(formatDryRunOutput('a.txt', 'x', 'y', 3, false), /将替换 1 处/);
  // 删除场景（空 newString）
  assert.match(formatDryRunOutput('a.txt', 'x', '', 1, false), /old: "x" → new: ""/);
});

test('EditTool 拒绝编辑 GBK 文件且字节不变', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-edit-gbk-'));
  const file = path.join(dir, 'gbk.txt');
  const before = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
  fs.writeFileSync(file, before);
  const r = await new EditTool().execute({ filePath: file, oldString: '中文', newString: '英文' });
  assert.strictEqual(r.success, false);
  assert.match(r.error, /GBK|编码/);
  assert.deepStrictEqual(fs.readFileSync(file), before);
});

test('EditTool 拒绝编辑二进制文件且字节不变', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-edit-bin-'));
  const file = path.join(dir, 'a.png');
  const before = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  fs.writeFileSync(file, before);
  const r = await new EditTool().execute({ filePath: file, oldString: 'PNG', newString: 'X' });
  assert.strictEqual(r.success, false);
  assert.match(r.error, /二进制|编码/);
  assert.deepStrictEqual(fs.readFileSync(file), before);
});

test('EditTool 保留 UTF-16BE 编码和 BOM', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-edit-utf16be-'));
  const file = path.join(dir, 'be.txt');
  const le = Buffer.from('中文', 'utf16le');
  for (let i = 0; i + 1 < le.length; i += 2) {
    const t = le[i]; le[i] = le[i + 1]; le[i + 1] = t;
  }
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xfe, 0xff]), le]));
  const r = await new EditTool().execute({ filePath: file, oldString: '中', newString: '英' });
  assert.strictEqual(r.success, true);
  const buf = fs.readFileSync(file);
  assert.deepStrictEqual(buf.subarray(0, 2), Buffer.from([0xfe, 0xff]));
  const body = Buffer.from(buf.subarray(2));
  for (let i = 0; i + 1 < body.length; i += 2) {
    const t = body[i]; body[i] = body[i + 1]; body[i + 1] = t;
  }
  assert.strictEqual(body.toString('utf16le'), '英文');
});

test('EditTool 保留 UTF-8 BOM', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-edit-bom-'));
  const file = path.join(dir, 'bom.txt');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('中文', 'utf8')]));
  const r = await new EditTool().execute({ filePath: file, oldString: '中文', newString: '英文' });
  assert.strictEqual(r.success, true);
  const decoded = decodeTextBuffer(fs.readFileSync(file));
  assert.strictEqual(decoded.bom, true);
  assert.strictEqual(decoded.text, '英文');
});

test('EditTool 保留 UTF-16LE 编码和 BOM', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-edit-utf16-'));
  const file = path.join(dir, 'utf16.txt');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文', 'utf16le')]));
  const r = await new EditTool().execute({ filePath: file, oldString: '中文', newString: '英文' });
  assert.strictEqual(r.success, true);
  const decoded = decodeTextBuffer(fs.readFileSync(file));
  assert.strictEqual(decoded.encoding, 'utf16le');
  assert.strictEqual(decoded.bom, true);
  assert.strictEqual(decoded.text, '英文');
});

