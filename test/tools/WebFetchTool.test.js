'use strict';
import { test, afterEach, vi } from 'vitest';
import assert from 'node:assert';
import { parseFetchArgs, formatFetchOutput, WebFetchTool } from '../../src/tools/impl/web-fetch.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

test('parseFetchArgs 正常', () => {
  assert.deepStrictEqual(parseFetchArgs('https://example.com'), { url: 'https://example.com' });
});

test('parseFetchArgs 空/非字符串抛错', () => {
  assert.throws(() => parseFetchArgs(''), /url must be a non-empty string/);
  assert.throws(() => parseFetchArgs(null), /url must be a non-empty string/);
  assert.throws(() => parseFetchArgs(123), /url must be a non-empty string/);
});

test('formatFetchOutput html 转 markdown', () => {
  const html = '<h1>标题</h1><p>内容</p>';
  const out = formatFetchOutput('https://example.com', 200, 'html', html, false);
  assert.match(out, /Fetched https:\/\/example\.com \(HTTP 200\)/);
  assert.match(out, /标题/);
  assert.match(out, /内容/);
});

test('formatFetchOutput text 原样', () => {
  const out = formatFetchOutput('https://example.com', 200, 'text', 'plain text', false);
  assert.match(out, /plain text/);
});

test('formatFetchOutput 截断 footer', () => {
  const long = 'x'.repeat(30000);
  const out = formatFetchOutput('https://example.com', 200, 'text', long, false);
  assert.match(out, /\(Content truncated/);
});

test('formatFetchOutput 显式 truncated 参数', () => {
  const out = formatFetchOutput('https://example.com', 200, 'text', 'abc', true);
  assert.match(out, /\(Content truncated/);
});

test('formatFetchOutput 截断不切开 emoji 代理对', () => {
  const body = 'a'.repeat(19999) + '😀';
  const out = formatFetchOutput('https://example.com', 200, 'text', body, false);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out));
  assert.match(out, /\(Content truncated/);
});

test('formatFetchOutput 截断只保留一个 footer', () => {
  const out = formatFetchOutput('https://example.com', 200, 'text', 'x'.repeat(19999), false);
  assert.strictEqual((out.match(/Content truncated/g) || []).length, 1);
  assert.ok(out.length <= 20000);
});

test('WebFetchTool 按 HTML meta charset（属性顺序打乱）解码', async () => {
  const body = Buffer.concat([
    Buffer.from('<html><head><meta content="text/html; charset=gbk" http-equiv="Content-Type"></head><body>'),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), // 中文
    Buffer.from('</body></html>'),
  ]);
  vi.stubGlobal('fetch', async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html' },
  }));
  const r = await new WebFetchTool().execute({ url: 'https://example.com/meta-order' });
  assert.strictEqual(r.success, true);
  assert.match(r.data, /中文/);
  assert.ok(!r.data.includes('\uFFFD'));
});

test('WebFetchTool 字节上限切在 UTF-8 字符中间时不误判 GBK', async () => {
  const body = Buffer.from('a'.repeat(511999) + '中', 'utf8');
  vi.stubGlobal('fetch', async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  }));
  const r = await new WebFetchTool().execute({ url: 'https://example.com/truncated-utf8' });
  assert.strictEqual(r.success, true);
  assert.ok(!r.data.includes('\uFFFD'));
  assert.match(r.data, /Content truncated/);
});

test('WebFetchTool GBK 响应在字节上限处被裁断时仍能解码', async () => {
  // 3 字节一组：GBK 的“你”(C4 E3) + ASCII a；512000 字节会切在 E3 后。
  const unit = Buffer.from([0xc4, 0xe3, 0x61]);
  const body = Buffer.concat(Array.from({ length: 170668 }, () => unit));
  vi.stubGlobal('fetch', async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=gbk' },
  }));
  const r = await new WebFetchTool().execute({ url: 'https://example.com/truncated-gbk' });
  assert.strictEqual(r.success, true);
  assert.match(r.data, /Content truncated/);
  assert.ok(r.data.includes('你'));
});

test('WebFetchTool 按 UTF-16LE BOM 解码', async () => {
  const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文', 'utf16le')]);
  vi.stubGlobal('fetch', async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/plain' },
  }));
  const r = await new WebFetchTool().execute({ url: 'https://example.com/utf16' });
  assert.strictEqual(r.success, true);
  assert.match(r.data, /中文/);
});

test('WebFetchTool 拒绝带 BOM 但内容为二进制的响应', async () => {
  const body = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
  ]);
  vi.stubGlobal('fetch', async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/plain' },
  }));
  const r = await new WebFetchTool().execute({ url: 'https://example.com/bom-bin' });
  assert.strictEqual(r.success, false);
  assert.match(r.error, /文本|二进制|编码/);
});


test('WebFetchTool 按响应头 charset=gbk 解码', async () => {
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
  vi.stubGlobal('fetch', async () => new Response(gbk, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=gbk' },
  }));
  const r = await new WebFetchTool().execute({ url: 'https://example.com/gbk' });
  assert.strictEqual(r.success, true);
  assert.match(r.data, /中文/);
  assert.ok(!r.data.includes('\uFFFD'));
});

test('WebFetchTool 按 HTML meta charset=gbk 解码', async () => {
  const body = Buffer.concat([
    Buffer.from('<html><head><meta charset="gbk"></head><body>'),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), // 中文
    Buffer.from('</body></html>'),
  ]);
  vi.stubGlobal('fetch', async () => new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html' },
  }));
  const r = await new WebFetchTool().execute({ url: 'https://example.com/meta-gbk' });
  assert.strictEqual(r.success, true);
  assert.match(r.data, /中文/);
});

test('WebFetchTool 站点把 UTF-8 误标成 gbk 时仍按实际字节解码', async () => {
  vi.stubGlobal('fetch', async () => new Response(Buffer.from('中文', 'utf8'), {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=gbk' },
  }));
  const r = await new WebFetchTool().execute({ url: 'https://example.com/mislabeled' });
  assert.strictEqual(r.success, true);
  assert.match(r.data, /中文/);
});

test('WebFetchTool 按响应头 charset=big5 解码', async () => {
  vi.stubGlobal('fetch', async () => new Response(Buffer.from([0xa4, 0xa4]), {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=big5' },
  }));
  const r = await new WebFetchTool().execute({ url: 'https://example.com/big5' });
  assert.strictEqual(r.success, true);
  assert.match(r.data, /中/);
});

test('WebFetchTool 二进制响应明确报错', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  vi.stubGlobal('fetch', async () => new Response(png, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  }));
  const r = await new WebFetchTool().execute({ url: 'https://example.com/a.png' });
  assert.strictEqual(r.success, false);
  assert.match(r.error, /文本|二进制|编码/);
});

