'use strict';
/**
 * cuckoo-js 协议解析。
 *
 * 网页模型只输出 ```run 代码块（兼容旧 ```cuckoo）；这里负责提取、从可见正文中剥离，
 * 以及把执行结果包成一条普通 user 消息。纯函数，不依赖 Electron。
 */

const CUCKOO_LANGS = new Set(['run', 'cuckoo', 'cuckoo-js']);
const FENCE_RE = /^(`{3,})([A-Za-z0-9_-]*)\s*$/;
const RESULT_MAX = 12000;

/**
 * 提取所有已闭合的 ```run / ```cuckoo 代码块。
 * 未闭合的块不返回，避免执行半截脚本。
 * @param {string} text 模型完整回复
 * @returns {string[]} 代码块内容（已 trim）
 */
export function extractCuckooBlocks(text: string): string[] {
  const lines = String(text || '').split(/\r?\n/);
  const blocks: string[] = [];
  let inBlock = false;
  let fenceLen = 0;
  let buf: string[] = [];

  for (const line of lines) {
    if (!inBlock) {
      const m = line.match(FENCE_RE);
      if (!m) continue;
      const lang = m[2].toLowerCase();
      if (CUCKOO_LANGS.has(lang)) {
        inBlock = true;
        fenceLen = m[1].length;
        buf = [];
      }
      continue;
    }
    const close = line.match(/^(`{3,})\s*$/);
    if (close && close[1].length >= fenceLen) {
      const code = buf.join('\n').trim();
      if (code) blocks.push(code);
      inBlock = false;
      fenceLen = 0;
      buf = [];
      continue;
    }
    buf.push(line);
  }
  return blocks;
}

/**
 * 从模型回复里移除 run/cuckoo 代码块，只留可见正文。
 * 普通代码块（js、json 等）原样保留；未闭合的块会一直隐藏到结尾，
 * 避免流式输出时把半截工具代码闪给用户。
 * @param {string} text 模型完整/累计回复
 * @returns {string} 可见正文
 */
export function stripCuckooBlocks(text: string): string {
  const lines = String(text || '').split(/\r?\n/);
  const out: string[] = [];
  let inBlock = false;
  let fenceLen = 0;

  for (const line of lines) {
    if (!inBlock) {
      const m = line.match(FENCE_RE);
      if (m && CUCKOO_LANGS.has(m[2].toLowerCase())) {
        inBlock = true;
        fenceLen = m[1].length;
        continue;
      }
      out.push(line);
      continue;
    }
    const close = line.match(/^(`{3,})\s*$/);
    if (close && close[1].length >= fenceLen) {
      // 一块只留一个空行，保持前后文可读，不把整段工具代码漏出去。
      out.push('');
      inBlock = false;
      fenceLen = 0;
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

/**
 * 把本地执行结果包成普通 user 消息。随机前缀让模型不会把结果误当成
 * 自己上一轮的 assistant 文本，也降低网页端「重复上下文」的机械感。
 * @param {{success:boolean, output?:string, error?:string}} result
 * @param {string} [prefix] 测试/自定义前缀；不传则随机
 * @returns {string}
 */
export function formatCuckooResult(
  result: { success: boolean; output?: string; error?: string },
  prefix?: string,
): string {
  const picked = prefix || pickPrefix();
  const body = result && result.success
    ? String(result.output || '(无输出)')
    : String((result && result.output) || ('ERROR: ' + String((result && result.error) || '工具执行失败')));
  return picked + '\n' + clipMiddle(body, RESULT_MAX);
}

/**
 * 把同一轮的多块执行结果合并成一条 user 消息。
 *
 * 多块结果不能复用单块的随机前缀：一旦外层固定 success=true，某块失败也会被
 * 包装成“跑完了”；而且逐块截断后再整体截断，会优先吃掉后面的块。这里改成
 * 显式块号 + 逐块成败 + 按总预算分配正文空间，保证顺序和区分度。
 * @param {Array<{success:boolean, output?:string, error?:string}>} results
 * @returns {string}
 */
export function formatCuckooBatch(
  results: Array<{ success: boolean; output?: string; error?: string }>,
): string {
  const list = Array.isArray(results) ? results : [];
  if (list.length === 0) return '';
  if (list.length === 1) return formatCuckooResult(list[0]);

  const total = list.length;
  const okCount = list.filter((r) => r && r.success).length;
  const title = '多块执行结果（共 ' + total + ' 块，成功 ' + okCount + ' 块，失败 ' + (total - okCount) + ' 块）：';
  const headers = list.map((r, i) => '【第 ' + (i + 1) + '/' + total + ' 块 · ' + (r && r.success ? '成功' : '失败') + '】');
  const fixed = title.length + 1
    + headers.reduce((sum, h) => sum + h.length + 1, 0)
    + 2 * (total - 1);
  let bodyBudget = Math.max(120, Math.floor((RESULT_MAX - fixed) / total));
  const render = () => {
    const sections = list.map((r, i) => {
      const body = r && r.success
        ? String(r.output || '(无输出)')
        : String((r && r.output) || ('ERROR: ' + String((r && r.error) || '工具执行失败')));
      return headers[i] + '\n' + clipMiddle(body, bodyBudget);
    });
    return title + '\n' + sections.join('\n\n');
  };
  let out = render();
  let guard = 0;
  // 极端多块时 headers 本身占满预算：再压缩正文，不靠外层截断吃掉末尾块。
  while (out.length > RESULT_MAX && bodyBudget > 40 && guard++ < 20) {
    bodyBudget = Math.max(40, bodyBudget - Math.max(8, Math.ceil((out.length - RESULT_MAX) / total)));
    out = render();
  }
  return out;
}

/**
 * 工具卡片的单行预览。
 * @param {string} code
 * @returns {string}
 */
export function codePreview(code: string): string {
  return String(code || '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

function pickPrefix(): string {
  const prefixes = [
    '跑完了，结果：',
    '执行完了，结果：',
    '做完了，结果：',
    '处理完了，结果：',
  ];
  return prefixes[Math.floor(Math.random() * prefixes.length)];
}

function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 32) return text.slice(0, Math.max(0, max - 1)) + '…';
  const head = Math.floor(max * 0.45);
  const tail = Math.max(0, max - head - 24);
  return text.slice(0, head) + '\n...[结果过长，已截断]...\n' + (tail ? text.slice(-tail) : '');
}
