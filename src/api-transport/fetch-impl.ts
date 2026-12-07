/**
 * API transport 的统一 fetch 实现。
 *
 * Electron 主进程的 globalThis.fetch（undici）在部分 Windows 网络环境下
 * 不走 Chromium 的代理/系统网络配置，会直连超时；Electron net.fetch 走
 * Chromium 网络栈，能复用系统代理与证书。这里优先用 net.fetch，
 * 纯 Node（单测/脚本）环境回退到 globalThis.fetch。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let cached: typeof fetch | null = null;

export function apiFetch(): typeof fetch {
  if (cached) return cached;
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') {
      cached = electron.net.fetch.bind(electron.net) as typeof fetch;
      return cached;
    }
  } catch (_) {
    // 非 Electron 环境（vitest / 纯 Node 脚本）
  }
  const fallback = globalThis.fetch;
  if (typeof fallback !== 'function') throw new Error('当前运行环境没有 fetch');
  cached = fallback;
  return cached;
}
