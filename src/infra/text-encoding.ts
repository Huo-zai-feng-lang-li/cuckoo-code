/**
 * 文本编码检测与安全截断。
 *
 * 目标不是“猜对所有编码”，而是：
 * - 常见 UTF-8 / UTF-16 / GBK 能正确读；
 * - 二进制不硬解成乱码；
 * - 编辑时只允许能无损写回的编码，避免把文件改成另一种编码。
 */
import fs from 'node:fs';

export type TextEncoding = 'utf8' | 'utf16le' | 'utf16be' | 'gbk' | 'binary';

export interface DecodedText {
  text: string;
  encoding: TextEncoding;
  /** 原文件是否带 BOM；编辑写回时按原样保留。 */
  bom: boolean;
  binary: boolean;
}

export interface DecodeTextOptions {
  /** 是否允许把非 UTF-8 的文本回退成 GBK。默认 true。 */
  allowGbk?: boolean;
  /** 采样检测二进制的字节数。默认 8192。 */
  binarySampleBytes?: number;
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);
const UTF16BE_BOM = Buffer.from([0xfe, 0xff]);

function startsWith(buf: Buffer, prefix: Buffer): boolean {
  return buf.length >= prefix.length && buf.subarray(0, prefix.length).equals(prefix);
}

function decodeUtf8(buf: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (_) {
    return null;
  }
}

function decodeUtf16(buf: Buffer, encoding: 'utf16le' | 'utf16be'): string | null {
  try {
    return new TextDecoder(encoding === 'utf16le' ? 'utf-16le' : 'utf-16be', { fatal: true }).decode(buf);
  } catch (_) {
    return null;
  }
}

function decodeGbk(buf: Buffer): string | null {
  try {
    const text = new TextDecoder('gbk', { fatal: true }).decode(buf);
    // 理论上 fatal 不会产生替换符；保留检查，防止运行时实现差异。
    return text.includes('\uFFFD') ? null : text;
  } catch (_) {
    return null;
  }
}

/**
 * 无 BOM 的 UTF-16 ASCII 文本会呈现“每隔一个字节一个 0”的形态。
 * 只识别这种高置信度形态；中文 UTF-16 无 BOM 仍按未知/二进制处理，避免误判。
 */
function detectUtf16WithoutBom(buf: Buffer): 'utf16le' | 'utf16be' | null {
  const n = Math.min(buf.length, 8192);
  if (n < 8) return null;
  let evenZero = 0;
  let oddZero = 0;
  let pairs = 0;
  for (let i = 0; i + 1 < n; i += 2) {
    if (buf[i] === 0) evenZero++;
    if (buf[i + 1] === 0) oddZero++;
    pairs++;
  }
  if (pairs < 4) return null;
  const evenRatio = evenZero / pairs;
  const oddRatio = oddZero / pairs;
  if (oddRatio > 0.6 && evenRatio < 0.1) return 'utf16le';
  if (evenRatio > 0.6 && oddRatio < 0.1) return 'utf16be';
  return null;
}

/** 二进制启发式：NUL 或高比例控制字符。ESC 不算，避免 ANSI 日志误判。 */
function looksBinary(buf: Buffer, sampleBytes: number): boolean {
  const n = Math.min(buf.length, sampleBytes);
  if (n === 0) return false;
  let control = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b === 0x09 || b === 0x0a || b === 0x0d || b === 0x1b) continue;
    if (b < 0x20 || b === 0x7f) control++;
  }
  return control / n > 0.1;
}

/**
 * 判断一段内容是否应按二进制处理。BOM / 无 BOM UTF-16 先放行，
 * 避免把带 NUL 的合法 UTF-16 文本误判成二进制。
 */
export function isBinaryContent(buf: Buffer, sampleBytes = 8192): boolean {
  if (buf.length === 0) return false;
  if (startsWith(buf, UTF8_BOM) || startsWith(buf, UTF16LE_BOM) || startsWith(buf, UTF16BE_BOM)) return false;
  if (detectUtf16WithoutBom(buf)) return false;
  return looksBinary(buf, sampleBytes);
}

/**
 * 解码一段文本。检测顺序：BOM → 无 BOM UTF-16 → 严格 UTF-8 → GBK。
 * 二进制返回 `encoding: 'binary'`，由调用方决定报错还是占位。
 */
export function decodeTextBuffer(buf: Buffer, options: DecodeTextOptions = {}): DecodedText {
  if (buf.length === 0) {
    return { text: '', encoding: 'utf8', bom: false, binary: false };
  }

  if (startsWith(buf, UTF8_BOM)) {
    const text = decodeUtf8(buf.subarray(UTF8_BOM.length));
    return text === null
      ? { text: '', encoding: 'binary', bom: true, binary: true }
      : { text, encoding: 'utf8', bom: true, binary: false };
  }
  if (startsWith(buf, UTF16LE_BOM)) {
    const text = decodeUtf16(buf.subarray(UTF16LE_BOM.length), 'utf16le');
    return text === null
      ? { text: '', encoding: 'binary', bom: true, binary: true }
      : { text, encoding: 'utf16le', bom: true, binary: false };
  }
  if (startsWith(buf, UTF16BE_BOM)) {
    const text = decodeUtf16(buf.subarray(UTF16BE_BOM.length), 'utf16be');
    return text === null
      ? { text: '', encoding: 'binary', bom: true, binary: true }
      : { text, encoding: 'utf16be', bom: true, binary: false };
  }

  const utf16NoBom = detectUtf16WithoutBom(buf);
  if (utf16NoBom) {
    const text = decodeUtf16(buf, utf16NoBom);
    if (text !== null) {
      return { text, encoding: utf16NoBom, bom: false, binary: false };
    }
  }

  if (looksBinary(buf, options.binarySampleBytes ?? 8192)) {
    return { text: '', encoding: 'binary', bom: false, binary: true };
  }

  const utf8 = decodeUtf8(buf);
  if (utf8 !== null) {
    return { text: utf8, encoding: 'utf8', bom: false, binary: false };
  }

  if (options.allowGbk !== false) {
    const gbk = decodeGbk(buf);
    if (gbk !== null) {
      return { text: gbk, encoding: 'gbk', bom: false, binary: false };
    }
  }

  return { text: '', encoding: 'binary', bom: false, binary: true };
}

export function decodeTextFileSync(filePath: string, options?: DecodeTextOptions): DecodedText {
  return decodeTextBuffer(fs.readFileSync(filePath), options);
}

export async function decodeTextFile(filePath: string, options?: DecodeTextOptions): Promise<DecodedText> {
  return decodeTextBuffer(await fs.promises.readFile(filePath), options);
}

/** 编辑写回只允许能无损编码的格式；GBK 等需要先转 UTF-8。 */
export function isEditableEncoding(encoding: TextEncoding): encoding is 'utf8' | 'utf16le' | 'utf16be' {
  return encoding === 'utf8' || encoding === 'utf16le' || encoding === 'utf16be';
}

/** 按指定编码和 BOM 编码回 Buffer；不支持 GBK/二进制。 */
export function encodeText(text: string, encoding: TextEncoding, bom: boolean): Buffer {
  if (encoding === 'utf8') {
    const body = Buffer.from(text, 'utf8');
    return bom ? Buffer.concat([UTF8_BOM, body]) : body;
  }
  if (encoding === 'utf16le') {
    const body = Buffer.from(text, 'utf16le');
    return bom ? Buffer.concat([UTF16LE_BOM, body]) : body;
  }
  if (encoding === 'utf16be') {
    const le = Buffer.from(text, 'utf16le');
    const body = Buffer.from(le);
    for (let i = 0; i + 1 < body.length; i += 2) {
      const t = body[i];
      body[i] = body[i + 1];
      body[i + 1] = t;
    }
    return bom ? Buffer.concat([UTF16BE_BOM, body]) : body;
  }
  throw new Error('不支持写回编码: ' + encoding);
}

/** 按 Unicode 码点截断，避免切开 emoji 的代理对。 */
export function truncateCodePoints(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** 按 UTF-8 字节上限截断，回退到完整字符边界，避免留下 �。 */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/** 给错误提示用的可读编码名。 */
export function encodingLabel(encoding: TextEncoding): string {
  switch (encoding) {
    case 'utf8': return 'UTF-8';
    case 'utf16le': return 'UTF-16LE';
    case 'utf16be': return 'UTF-16BE';
    case 'gbk': return 'GBK';
    default: return '二进制/未知编码';
  }
}
