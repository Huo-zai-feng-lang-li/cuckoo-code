'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseWriteArgs, formatWriteOutput, WriteTool } from '../../src/tools/impl/write.js';
import { decodeTextBuffer, encodeText } from '../../src/infra/text-encoding.js';

test('parseWriteArgs 正常', () => {
  assert.deepStrictEqual(parseWriteArgs('a.txt', 'hello'), { filePath: 'a.txt', content: 'hello' });
  assert.deepStrictEqual(parseWriteArgs('a.txt', ''), { filePath: 'a.txt', content: '' });
});

test('parseWriteArgs 非法路径', () => {
  assert.throws(() => parseWriteArgs('', 'x'), /filePath must be a non-empty string/);
  assert.throws(() => parseWriteArgs('   ', 'x'), /filePath must be a non-empty string/);
});

test('parseWriteArgs content 非字符串', () => {
  assert.throws(() => parseWriteArgs('a.txt', 123), /content must be a string/);
  assert.throws(() => parseWriteArgs('a.txt', null), /content must be a string/);
});

test('formatWriteOutput create/update', () => {
  assert.match(formatWriteOutput('a.txt', 'create'), /Created file/);
  assert.match(formatWriteOutput('a.txt', 'update'), /Updated file/);
  assert.match(formatWriteOutput('a.txt', 'create'), /<path>a.txt<\/path>/);
});

test('WriteTool 新建文件写 UTF-8', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-write-new-'));
  const file = path.join(dir, 'new.txt');
  const r = await new WriteTool().execute({ filePath: file, content: '中文' });
  assert.strictEqual(r.success, true);
  const decoded = decodeTextBuffer(fs.readFileSync(file));
  assert.strictEqual(decoded.encoding, 'utf8');
  assert.strictEqual(decoded.text, '中文');
});

test('WriteTool 拒绝覆盖 GBK 文件且字节不变', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-write-gbk-'));
  const file = path.join(dir, 'gbk.txt');
  const before = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
  fs.writeFileSync(file, before);
  const r = await new WriteTool().execute({ filePath: file, content: '替换' });
  assert.strictEqual(r.success, false);
  assert.match(r.error, /GBK|编码/);
  assert.deepStrictEqual(fs.readFileSync(file), before);
});

test('WriteTool 拒绝覆盖二进制文件且字节不变', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-write-bin-'));
  const file = path.join(dir, 'a.png');
  const before = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  fs.writeFileSync(file, before);
  const r = await new WriteTool().execute({ filePath: file, content: 'X' });
  assert.strictEqual(r.success, false);
  assert.match(r.error, /二进制|编码/);
  assert.deepStrictEqual(fs.readFileSync(file), before);
});

test('WriteTool 覆盖 UTF-8 BOM 文件时保留 BOM', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-write-bom-'));
  const file = path.join(dir, 'bom.txt');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('旧', 'utf8')]));
  const r = await new WriteTool().execute({ filePath: file, content: '新' });
  assert.strictEqual(r.success, true);
  const decoded = decodeTextBuffer(fs.readFileSync(file));
  assert.strictEqual(decoded.bom, true);
  assert.strictEqual(decoded.text, '新');
});

test('WriteTool 覆盖 UTF-16LE BOM 文件时保留编码和 BOM', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-write-utf16le-'));
  const file = path.join(dir, 'le.txt');
  fs.writeFileSync(file, encodeText('旧', 'utf16le', true));
  const r = await new WriteTool().execute({ filePath: file, content: '新' });
  assert.strictEqual(r.success, true);
  const decoded = decodeTextBuffer(fs.readFileSync(file));
  assert.strictEqual(decoded.encoding, 'utf16le');
  assert.strictEqual(decoded.bom, true);
  assert.strictEqual(decoded.text, '新');
});

test('WriteTool 覆盖 UTF-16BE BOM 文件时保留编码和 BOM', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-write-utf16be-'));
  const file = path.join(dir, 'be.txt');
  fs.writeFileSync(file, encodeText('旧', 'utf16be', true));
  const r = await new WriteTool().execute({ filePath: file, content: '新' });
  assert.strictEqual(r.success, true);
  const decoded = decodeTextBuffer(fs.readFileSync(file));
  assert.strictEqual(decoded.encoding, 'utf16be');
  assert.strictEqual(decoded.bom, true);
  assert.strictEqual(decoded.text, '新');
});

