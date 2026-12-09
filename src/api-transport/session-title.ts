/**
 * API 会话标题生成。
 *
 * 会话列表不能长期显示首条用户原文（一句“你好啊”毫无辨识度）。
 * 这里用同一 API 连接发一次极小请求，让模型把首轮对话概括成短标题；
 * 失败一律静默——标题只是列表装饰，绝不能影响主对话。
 */
import { streamChat } from './client.js';
import type { ApiChatMessage, StreamChatResult } from './client.js';
import type { ApiTransportConfig } from './config.js';

const MAX_TITLE_CHARS = 12;
const MAX_USER_CHARS = 500;
const MAX_ASSISTANT_CHARS = 800;
const TITLE_TIMEOUT_MS = 30_000;
// 推理型模型会先花掉一段思考 token；给太小会导致标题为空，512 对一句话标题足够。
const TITLE_MAX_OUTPUT_TOKENS = 512;

const TITLE_SYSTEM_PROMPT = [
  '你是会话标题生成器。根据第一轮对话，用不超过 12 个汉字概括主题。',
  '只输出标题本身：不要引号、标点、序号、解释，也不要换行。',
].join('\n');

/** 去掉模型爱加的引号/书名号/编号/句末标点；多行只取第一行。 */
export function sanitizeSessionTitle(raw: string): string {
  // 先去掉整段代码围栏（``` / ```ts），否则第一行只剩 ``` 会被当成空标题
  let text = String(raw == null ? '' : raw).replace(/```[a-zA-Z]*/g, ' ').trim();
  text = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
  text = text.replace(/^(?:标题|会话标题|title)\s*[:：]\s*/i, '');
  text = text.replace(/^[\s"'“”‘’「」『』《》#*\-–—]+/, '');
  text = text.replace(/[\s"'“”‘’「」『』《》。.！!？?：:；;，,、*_]+$/, '');
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return Array.from(text).slice(0, MAX_TITLE_CHARS).join('').trim();
}

function clip(text: string, limit: number): string {
  const value = String(text || '').trim();
  return value.length > limit ? value.slice(0, limit) + '…' : value;
}

/** 首轮对话 → 标题请求消息；单独导出便于单测钉住裁剪与角色。 */
export function buildSessionTitleMessages(firstUser: string, assistant: string): ApiChatMessage[] {
  const user = clip(firstUser, MAX_USER_CHARS);
  const reply = clip(assistant, MAX_ASSISTANT_CHARS);
  const body = reply ? '用户：' + user + '\n助手：' + reply : '用户：' + user;
  return [
    { role: 'system', content: TITLE_SYSTEM_PROMPT },
    { role: 'user', content: body },
  ];
}

export interface GenerateSessionTitleOptions {
  config: ApiTransportConfig;
  firstUser: string;
  assistant: string;
  /**
   * cuckoo-js 网关需要 conversation_id 才会复用网页线程；
   * 传一个按 API 会话固定的标题专用 id，避免每次标题请求都新建一个网关会话。
   */
  conversationId?: string;
  /** 便于单测注入；默认走真实 streamChat */
  streamImpl?: (opts: any) => Promise<StreamChatResult>;
  timeoutMs?: number;
}

/**
 * 生成会话标题；任何异常/空结果都返回空串，由调用方决定是否保留原标题。
 */
export async function generateSessionTitle(opts: GenerateSessionTitleOptions): Promise<string> {
  if (!opts.firstUser || !String(opts.firstUser).trim()) return '';
  const stream = opts.streamImpl || streamChat;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch (_) { /* ignore */ }
  }, Math.max(1000, opts.timeoutMs || TITLE_TIMEOUT_MS));
  try {
    const result = await stream({
      config: opts.config,
      messages: buildSessionTitleMessages(opts.firstUser, opts.assistant),
      conversationId: opts.conversationId,
      signal: controller.signal,
      maxOutputTokens: TITLE_MAX_OUTPUT_TOKENS,
      maxRetries: 0,
      timeoutMs: Math.max(1000, opts.timeoutMs || TITLE_TIMEOUT_MS),
      usageReporting: 'off',
    });
    return sanitizeSessionTitle(result && result.text ? result.text : '');
  } catch (_) {
    return '';
  } finally {
    clearTimeout(timer);
  }
}
