'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import {
  decodeTextBuffer,
  encodeText,
  isBinaryContent,
  isEditableEncoding,
  truncateCodePoints,
  truncateUtf8Bytes,
} from '../../src/infra/text-encoding.js';

test('decodeTextBuffer: UTF-8 中文', () => {
  const r = decodeTextBuffer(Buffer.from('中文 ✔', 'utf8'));
  assert.strictEqual(r.encoding, 'utf8');
  assert.strictEqual(r.text, '中文 ✔');
  assert.strictEqual(r.binary, false);
});

test('decodeTextBuffer: UTF-8 BOM 保留标记并去掉 BOM 字符', () => {
  const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('中文', 'utf8')]);
  const r = decodeTextBuffer(buf);
  assert.strictEqual(r.encoding, 'utf8');
  assert.strictEqual(r.bom, true);
  assert.strictEqual(r.text, '中文');
});

test('decodeTextBuffer: UTF-16LE/BE BOM', () => {
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文', 'utf16le')]);
  const beText = Buffer.from('中文', 'utf16le');
  for (let i = 0; i + 1 < beText.length; i += 2) {
    const t = beText[i];
    beText[i] = beText[i + 1];
    beText[i + 1] = t;
  }
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), beText]);
  assert.strictEqual(decodeTextBuffer(le).text, '中文');
  assert.strictEqual(decodeTextBuffer(le).encoding, 'utf16le');
  assert.strictEqual(decodeTextBuffer(be).text, '中文');
  assert.strictEqual(decodeTextBuffer(be).encoding, 'utf16be');
});

test('decodeTextBuffer: 无 BOM 的 ASCII UTF-16LE 可识别', () => {
  const buf = Buffer.from('Hello', 'utf16le');
  const r = decodeTextBuffer(buf);
  assert.strictEqual(r.encoding, 'utf16le');
  assert.strictEqual(r.text, 'Hello');
});

test('decodeTextBuffer: GBK 回退', () => {
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
  const r = decodeTextBuffer(gbk);
  assert.strictEqual(r.encoding, 'gbk');
  assert.strictEqual(r.text, '中文');
});

test('decodeTextBuffer: 二进制拒绝硬解', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const r = decodeTextBuffer(png);
  assert.strictEqual(r.binary, true);
  assert.strictEqual(r.encoding, 'binary');
  assert.strictEqual(r.text, '');
});

test('isBinaryContent: ANSI 日志不算二进制，UTF-16 BOM 先放行', () => {
  assert.strictEqual(isBinaryContent(Buffer.from('\u001b[32m中文\u001b[39m', 'utf8')), false);
  assert.strictEqual(isBinaryContent(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00])), true);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文', 'utf16le')]);
  assert.strictEqual(isBinaryContent(utf16), false);
});

test('encodeText: UTF-8/UTF-16 与 BOM 往返', () => {
  for (const encoding of ['utf8', 'utf16le', 'utf16be']) {
    // UTF-16 无 BOM 只保证 ASCII 可识别；中文 UTF-16 走带 BOM 的路径。
    for (const bom of encoding === 'utf8' ? [false, true] : [true]) {
      const buf = encodeText('中文 ✔', encoding, bom);
      const r = decodeTextBuffer(buf);
      assert.strictEqual(r.encoding, encoding);
      assert.strictEqual(r.bom, bom);
      assert.strictEqual(r.text, '中文 ✔');
    }
  }
  assert.strictEqual(isEditableEncoding('gbk'), false);
  assert.strictEqual(isEditableEncoding('utf8'), true);
});

test('truncateCodePoints: 不切开 emoji', () => {
  assert.strictEqual(truncateCodePoints('a😀b', 2), 'a');
  assert.strictEqual(truncateCodePoints('a😀b', 3), 'a😀');
  assert.strictEqual(truncateCodePoints('中文', 10), '中文');
});

test('truncateUtf8Bytes: 不留下半个中文字符', () => {
  const s = '中文abc';
  const out = truncateUtf8Bytes(s, 4);
  assert.strictEqual(out, '中');
  assert.ok(!out.includes('\uFFFD'));
});
