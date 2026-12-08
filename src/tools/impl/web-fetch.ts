import { Tool } from '../core/Tool.js';
import type { ToolApiMeta } from '../core/Tool.js';
import { ToolResult } from '../core/ToolResult.js';
import TurndownService from 'turndown';
import { gfm } from '@joplin/turndown-plugin-gfm';
import { assertUrlAllowed } from '../../infra/ssrf-guard.js';
import { decodeTextBuffer, isBinaryContent, truncateCodePoints } from '../../infra/text-encoding.js';

// ========== D12：API 契约元数据（构建期生成 api.d.ts）==========
export const apiMetas: ToolApiMeta[] = [
  {
    order: 12,
    category: 'WebFetch',
    name: 'webFetch',
    doc: [
      '获取指定 HTTP(S) URL 的内容并解码为文本。',
      'HTML 会转换为 Markdown（turndown + GFM）。',
      '返回纯文本：Fetched <url> (HTTP <status>) + 正文。',
      '内容超过上限（约 20000 字符）会截断并附 footer。',
      '出于安全考虑，可在设置里开启"拒绝访问内网地址"（默认关闭）。',
    ].join('\n'),
    params: 'url: string',
    returns: 'Promise<string>',
    paramDocs: {
      url: '要获取的 HTTP(S) URL',
    },
    throws: 'URL 为空、非 http/https、指向内网/保留地址、请求超时或失败时抛出异常',
  },
];

// 内部固定上限，不暴露给模型
const FETCH_TIMEOUT_MS = 15000;
const FETCH_MAX_OUTPUT_CHARS = 20000;
/** SSRF 守卫开启时手动跟随的最大重定向跳数（修 A-001：每跳都过 assertUrlAllowed） */
const MAX_REDIRECT_HOPS = 5;

/**
 * 带 SSRF 逐跳校验的 fetch（修 A-001）。
 *
 * 守卫开启时用 redirect:'manual' 手动跟随 3xx：每一跳的 URL 都过 assertUrlAllowed，
 * 再发下一个请求——杜绝"首跳公网放行、302 跳进内网"的绕过（undici 在 manual 模式下
 * 会原样返回 3xx 响应与 Location 头，本机 Node 22 已实证）。
 * 守卫关闭时保持原行为（默认 follow，只许 http/https）。
 *
 * @param initialUrl 首跳 URL
 * @param guard 是否开启 SSRF 逐跳校验
 * @param signal  AbortSignal（超时）
 * @returns 最终响应（非 3xx 或跳数用尽）
 */
async function fetchWithSsrfGuard(initialUrl: string, guard: boolean, signal: AbortSignal): Promise<Response> {
  if (!guard) {
    return await fetch(initialUrl, { method: 'GET', signal });
  }
  let currentUrl = initialUrl;
  for (let hop = 0; ; hop++) {
    await assertUrlAllowed(currentUrl);
    const res = await fetch(currentUrl, { method: 'GET', signal, redirect: 'manual' });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location) return res;
    try { res.body?.cancel(); } catch (_) { /* 3xx 响应体无需读取 */ }
    if (hop >= MAX_REDIRECT_HOPS) {
      throw new Error('重定向次数超过上限（' + MAX_REDIRECT_HOPS + ' 跳），已中止');
    }
    currentUrl = new URL(location, currentUrl).toString();
  }
}

/**
 * 从 Content-Type 中提取 charset；没有返回 null。
 */
function charsetFromContentType(contentType: string): string | null {
  const m = /charset\s*=\s*["']?\s*([^;"'\s]+)/i.exec(contentType || '');
  return m ? m[1].toLowerCase() : null;
}

/**
 * 从 HTML 前 4KB 找 <meta charset> / http-equiv Content-Type。
 * 用 latin1 读头部即可，标签和 charset 名都是 ASCII。
 */
function metaAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    let value = m[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    attrs[m[1].toLowerCase()] = value;
  }
  return attrs;
}

function charsetFromHtml(buffer: Buffer): string | null {
  const head = buffer.subarray(0, 4096).toString('latin1');
  const metaTags = head.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of metaTags) {
    const attrs = metaAttributes(tag);
    if (attrs.charset) return attrs.charset.toLowerCase();
    if ((attrs['http-equiv'] || '').toLowerCase() !== 'content-type' || !attrs.content) continue;
    const fromContent = /charset\s*=\s*([a-z0-9._-]+)/i.exec(attrs.content);
    if (fromContent) return fromContent[1].toLowerCase();
  }
  return null;
}

function hasBom(buffer: Buffer): boolean {
  return (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf)
    || (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe)
    || (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff);
}

/**
 * 512KB 上限按字节截断时，最后一个 UTF-8 字符可能只读了一半。
 * 只在这种边界场景下退回到完整字符边界，避免严格 UTF-8 失败后误走 GBK 解码。
 */
function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  let i = buffer.length - 1;
  let continuation = 0;
  while (i >= 0 && (buffer[i] & 0xc0) === 0x80 && continuation < 3) {
    i--;
    continuation++;
  }
  if (i < 0) return buffer;
  const lead = buffer[i];
  const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  if (needed > 1 && buffer.length - i < needed) return buffer.subarray(0, i);
  return buffer;
}

function decodeWithCharset(buffer: Buffer, charset: string): string | null {
  const aliases: Record<string, string> = {
    'utf8': 'utf-8',
    'gb2312': 'gbk',
    'x-gbk': 'gbk',
  };
  const label = aliases[charset] || charset;
  try {
    return new TextDecoder(label, { fatal: false }).decode(buffer);
  } catch (_) {
    return null;
  }
}

/**
 * 网页文本解码顺序：BOM → 响应头 charset → HTML meta charset → UTF-8/GBK 回退。
 * 响应声明了 charset 但解出大量替换符时，回退到统一检测器，避免站点标错编码直接乱码。
 */
function decodeResponseText(buffer: Buffer, contentType: string, bodyKind: 'html' | 'text'): string | null {
  if (isBinaryContent(buffer)) return null;
  const detected = decodeTextBuffer(buffer);
  if (detected.binary) return null;
  if (detected.bom || hasBom(buffer)) return detected.text;

  const declared = charsetFromContentType(contentType) || (bodyKind === 'html' ? charsetFromHtml(buffer) : null);
  if (declared) {
    // 字节本身是合法 UTF-8 时优先相信实际字节：不少站点把 UTF-8 页面误标成 gbk，
    // 反过来真 GBK 页面极少能通过严格 UTF-8 解码。
    if (detected.encoding === 'utf8' && !/^utf-?8$/i.test(declared)) return detected.text;
    const text = decodeWithCharset(buffer, declared);
    if (text !== null) {
      // 少量替换符可能是网页本身损坏；大量替换符说明 charset 声明不可信。
      const replacements = (text.match(/\uFFFD/g) || []).length;
      if (replacements <= Math.max(3, Math.floor(text.length * 0.01))) return text;
    }
  }
  return detected.binary ? null : detected.text;
}

/**
 * 512KB 截断可能砍在 GBK/UTF-8 字符中间，严格解码会失败。
 * 只在“已截断”场景下用非致命解码兜底，优先选择替换符最少的结果。
 */
function decodeResponseLoose(buffer: Buffer, contentType: string, bodyKind: 'html' | 'text'): string | null {
  const declared = charsetFromContentType(contentType) || (bodyKind === 'html' ? charsetFromHtml(buffer) : null);
  const labels = [declared, 'utf-8', 'gbk'].filter((v): v is string => !!v);
  let best: string | null = null;
  let bestBad = Infinity;
  for (const label of labels) {
    const text = decodeWithCharset(buffer, label);
    if (text === null) continue;
    const bad = (text.match(/\uFFFD/g) || []).length;
    if (bad < bestBad) {
      best = text;
      bestBad = bad;
    }
  }
  return best;
}

/**
 * HTML → Markdown 转换器（对齐 dsh）。
 * - atx 标题、fenced 代码块、- 列表
 * - GFM 插件支持表格/删除线
 * - 移除 script/style/noscript（不保留其文本）
 */
const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
});
turndown.use(gfm);
turndown.remove(['script', 'style', 'noscript']);

/**
 * 对齐 dsh parseFetchArgs：url trim 非空。
 */
function parseFetchArgs(url: any): { url: string } {
  if (typeof url !== 'string' || url.trim().length === 0) {
    throw new Error('url must be a non-empty string');
  }
  return { url };
}

/**
 * 对齐 dsh renderBody：根据 body kind 处理。
 */
function renderBody(kind: string, content: string): { text: string; sourceTruncated: boolean } {
  // 注意：必须先"全文转 Markdown"，再截断。
  // 若先截断原始 HTML：很多网站（如 Bing）头部有大段 <script>/<head>，
  // 截断后全是脚本，turndown 移除 script/style 后正文为空（表现为"只返回标题"）。
  if (kind === 'html') {
    let md: string;
    try {
      md = turndown.turndown(content);
    } catch (e) {
      // 转换失败降级为原始 HTML
      md = content;
    }
    const sliced = truncateCodePoints(md, FETCH_MAX_OUTPUT_CHARS);
    return { text: sliced, sourceTruncated: sliced.length !== md.length };
  }
  // text
  const sliced = truncateCodePoints(content, FETCH_MAX_OUTPUT_CHARS);
  return { text: sliced, sourceTruncated: sliced.length !== content.length };
}

/**
 * 对齐 dsh formatFetchOutput：
 * Fetched <url> (HTTP <status>)

<正文>
 * 截断时加 footer。
 */
function formatFetchOutput(url: string, statusCode: number, bodyKind: string, bodyContent: string, truncated: boolean): string {
  const rendered = renderBody(bodyKind, bodyContent);
  const header = 'Fetched ' + url + ' (HTTP ' + statusCode + ')\n\n';
  // header 本身也占预算；正文刚好 20000 字符时，加上 header 也会触发截断。
  const wouldExceed = header.length + rendered.text.length > FETCH_MAX_OUTPUT_CHARS;
  const effectiveTruncated = truncated || rendered.sourceTruncated || wouldExceed;
  const footer = effectiveTruncated ? '\n\n(Content truncated. Fetch a more specific URL or section for the full text.)' : '';
  // 先给 header/footer 留预算，避免正文把 footer 挤掉后又重复追加一次。
  const bodyBudget = Math.max(0, FETCH_MAX_OUTPUT_CHARS - header.length - footer.length);
  const body = truncateCodePoints(rendered.text, bodyBudget);
  let full = header + body + footer;
  if (full.length > FETCH_MAX_OUTPUT_CHARS) {
    full = truncateCodePoints(full, FETCH_MAX_OUTPUT_CHARS);
  }
  return full;
}

/**
 * web_fetch 工具 - 对齐 dsh。
 * 只接受 url 参数，返回转 Markdown 后的纯文本。
 */
class WebFetchTool extends Tool {
  constructor() {
    super(
      'webFetch',
      '获取指定 HTTP(S) URL 的内容并解码为文本。HTML 会转换为 Markdown（turndown + GFM）。返回纯文本：Fetched <url> (HTTP <status>) + 正文。内容超过上限（约 20000 字符）会截断并附 footer。出于安全考虑，可在设置里开启"拒绝访问内网地址"（默认关闭）。',
      {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: '要获取的 HTTP(S) URL'
          }
        },
        required: ['url'],
        additionalProperties: false
      },
      'webFetch(url)'
    );
  }

  getPromptSection() {
    return {
      name: 'tool:webFetch',
      order: 111,
      text: '使用 webFetch 工具获取指定 HTTP(S) URL 的内容。返回解码为文本的页面内容（HTML 转 Markdown）。内容超过约 20000 字符会截断并附 footer。使用其内容时，请以 markdown 链接形式引用 URL。'
    };
  }

  async execute(params: any): Promise<ToolResult> {
    const { url, ssrfGuard } = params;

    try {
      const input = parseFetchArgs(url);

      // 两种模式都只允许 http/https 协议。
      // SSRF 守卫（**默认关闭**）开启时：拒绝内网/回环/链路本地/保留地址，
      // 且 302 重定向的每一跳都过 assertUrlAllowed（修 A-001，防首跳公网放行后跳进内网）。
      {
        const protocol = new URL(input.url).protocol;
        if (protocol !== 'http:' && protocol !== 'https:') {
          return ToolResult.error('仅支持 http/https 协议');
        }
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

      try {
        const response = await fetchWithSsrfGuard(input.url, ssrfGuard === true, controller.signal);

        // 流式读取，限制大小
        const reader = response.body ? response.body.getReader() : null;
        let receivedBytes = 0;
        const chunks: Uint8Array[] = [];
        let truncated = false;
        const MAX_BYTES = 512000;

        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            receivedBytes += value!.byteLength;
            if (receivedBytes > MAX_BYTES) {
              const remaining = MAX_BYTES - (receivedBytes - value!.byteLength);
              if (remaining > 0) chunks.push(value!.slice(0, remaining));
              truncated = true;
              try { await reader.cancel(); } catch (_) {}
              break;
            }
            chunks.push(value!);
          }
        }

        clearTimeout(timeoutId);

        const buffer = Buffer.concat(chunks.map(c => Buffer.from(c)));

        // 判断 body kind：content-type 含 html 则为 html，否则 text
        const contentType = response.headers.get('content-type') || '';
        const bodyKind = contentType.includes('text/html') || contentType.includes('application/xhtml') ? 'html' : 'text';
        // 字节上限可能切在 UTF-8 字符中间；只在无 BOM 时裁到完整字符边界。
        const decodeBuffer = truncated && !hasBom(buffer) ? trimIncompleteUtf8Tail(buffer) : buffer;
        let rawText = decodeResponseText(decodeBuffer, contentType, bodyKind);
        if (rawText === null && truncated && !isBinaryContent(buffer)) {
          // GBK 等双字节编码被裁在中间时，裁 UTF-8 尾巴可能反而解不开；用非致命解码兜底。
          rawText = decodeResponseLoose(buffer, contentType, bodyKind);
        }

        if (rawText === null) {
          return ToolResult.error('响应不是可识别的文本内容（可能是二进制或未知编码）');
        }

        console.log('[WebFetchTool] 抓取完成:', input.url, 'HTTP', response.status, 'kind=' + bodyKind);

        return ToolResult.success(formatFetchOutput(response.url || input.url, response.status, bodyKind, rawText, truncated));
      } catch (err: any) {
        clearTimeout(timeoutId);
        if (err.name === 'AbortError') {
          return ToolResult.error('请求超时 (超过 ' + FETCH_TIMEOUT_MS + 'ms)');
        }
        // SSRF 守卫拒绝 / 重定向超限：直接透传原因（与首跳校验报错口径一致）
        if (/^(拒绝访问|无法解析|仅支持|重定向次数)/.test(err.message || '')) {
          return ToolResult.error(err.message);
        }
        return ToolResult.error('请求失败: ' + err.message);
      }
    } catch (err: any) {
      return ToolResult.error('web_fetch 失败: ' + err.message);
    }
  }
}

/** JsRunner 沙箱注入：定义 globalThis.webFetch。 */
export function bootstrap(__call: any): void {
  (globalThis as any).webFetch = async function (url: any) {
    return await __call('webFetch', { url: url });
  };
}

export { WebFetchTool, parseFetchArgs, formatFetchOutput };
