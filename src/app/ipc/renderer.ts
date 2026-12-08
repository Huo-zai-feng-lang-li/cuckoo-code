/**
 * IPC：与渲染进程的原生交互（通知、输入事件注入）
 */
import { createRequire } from 'node:module';
import * as windowState from '../window.js';
import * as profileManager from '../profile.js';
import { showSystemNotification } from '../notification-window.js';
import { assertSenderOk } from '../ipc-guard.js';

const require = createRequire(import.meta.url);
const { ipcMain } = require('electron');

/**
 * 把窗口强制带到前台。
 * Windows 前台锁定：仅 show()+focus() 常无法从后台抢焦点，
 * 用「先置顶再取消 + moveTop」双保险。
 */
function bringWindowToFront(win: any): void {
  if (!win || win.isDestroyed()) return;
  try {
    if (win.isMinimized()) win.restore();
    win.show();
    // 临时置顶，绕过 Windows 前台锁定，再取消置顶
    win.setAlwaysOnTop(true);
    win.focus();
    win.setAlwaysOnTop(false);
    if (typeof win.moveTop === 'function') win.moveTop();
  } catch (_) { /* ignore */ }
}

/**
 * 当前窗口是否处于纯净模式（harness 视图在前台）。
 * 纯净模式下 AI 网页只是被移到屏幕外、setVisible 仍为 true，照样能被 focus，
 * 所以主进程绝不能在这条路径上主动抢键盘焦点。
 */
function isHarnessActive(event: any): boolean {
  try {
    const ctx: any = windowState.getContextByWebContents(event.sender);
    return !!(ctx && ctx.win && !ctx.win.isDestroyed() && ctx.win.__ckHarnessVisible);
  } catch (_) {
    return false;
  }
}

/**
 * AI 任务完成通知：窗口已聚焦则不打扰；否则弹自绘浮窗并让任务栏/Dock 闪烁。
 * 网页模式（bridge 拦截）与 API 模式（api-transport）共用此实现，避免两套行为漂移。
 * @param ctx 目标窗口上下文（可空，空则退回主窗口）
 * @param summary AI 最后回复摘要，作为浮窗正文
 */
function notifyAiTaskDone(ctx: any, summary: any = ''): { success: boolean; skipped?: boolean; reason?: string } {
  // 子代理窗口：完成属内部过程，不弹通知、不闪烁（只有父/主对话真正完成才通知）
  if (ctx && ctx.isSubagent) {
    return { success: true, skipped: true, reason: 'subagent-window' };
  }
  const win = ctx ? ctx.win : windowState.getMainWindow();

  if (win && !win.isDestroyed() && win.isFocused()) {
    return { success: true, skipped: true, reason: 'window-focused' };
  }

  if (!win || win.isDestroyed()) return { success: true, skipped: true, reason: 'no-window' };

  let windowName = 'Cuckoo Code';
  const profileId = ctx ? ctx.profileId : null;
  if (profileId) {
    const profile = profileManager.getProfileById(profileId);
    if (profile && profile.name) windowName = profile.name;
  }

  // 自绘浮窗（沿用限流浮窗的视觉语言），取代系统通知中心样式
  // 优先展示 AI 回复摘要（用户一眼可见说了什么）；无摘要时退回"回复已生成"
  // 与网页模式一致：正文压成单行并截 120 字，避免把 64K 输出整段塞进浮窗
  const summaryText = (typeof summary === 'string' ? summary.replace(/\s+/g, ' ').trim() : '').slice(0, 120);
  try {
    showSystemNotification({
      kind: 'success',
      title: 'AI 任务已完成',
      body: summaryText || (windowName + ' 的回复已生成'),
      durationMs: 4200,
      withImages: true,
      onClick: () => {
        try {
          // 动态重查：优先按 profileId 找当前窗口（原窗口关闭后重开也能命中）；
          // 找不到再退回弹通知时捕获的 win（若未销毁）。
          let target: any = null;
          if (profileId) {
            const ctx2 = windowState.getWindowByProfileId(profileId);
            if (ctx2 && ctx2.win && !ctx2.win.isDestroyed()) target = ctx2.win;
          }
          if (!target && win && !win.isDestroyed()) target = win;
          if (!target) {
            // 原窗口已关闭且无同 profile 窗口：退回主窗口
            const main = windowState.getMainWindow();
            if (main && !main.isDestroyed()) target = main;
          }
          if (target) bringWindowToFront(target);
        } catch (_) { /* ignore */ }
      },
    });
  } catch (_) { /* 通知失败不影响主流程 */ }

  try {
    win.flashFrame(true);
    win.once('focus', () => {
      if (!win.isDestroyed()) win.flashFrame(false);
    });
  } catch (_) { /* 闪烁失败不影响主流程 */ }

  return { success: true };
}

function registerRendererIpc(): void {
  // AI 回复完成时：窗口已聚焦则不打扰；否则弹通知并让任务栏/Dock 闪烁
  ipcMain.handle('show-ai-notification', async (event: any, { summary }: any = {}) => {
    try {
      const ctx = windowState.getContextByWebContents(event.sender);
      return notifyAiTaskDone(ctx, summary);
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // 站点原生发送：向聚焦输入框注入真实级 Enter（智谱只响应 isTrusted=true 的输入，合成事件免疫）
  ipcMain.handle('chat-send-enter', async (event: any) => {
    // X-001 第一层：仅合法 AI 页/自有窗口可注入输入事件
    if (!assertSenderOk(event).ok) return false;
    const sender = event.sender;
    if (!sender || sender.isDestroyed()) return false;
    // 纯净模式：AI 网页没有键盘焦点，sendInputEvent 会被 Chromium 静默丢弃（却返回 true 造成假阳性）。
    // 直接返回 false，让页面侧走 DOM 点击发送。
    if (isHarnessActive(event)) return false;
    try {
      sender.sendInputEvent({ type: 'keyDown', keyCode: 'Return', key: 'Enter' });
      sender.sendInputEvent({ type: 'char', keyCode: 'Return', key: '\r' });
      sender.sendInputEvent({ type: 'keyUp', keyCode: 'Return', key: 'Enter' });
      return true;
    } catch (err: any) {
      console.error('[Cuckoo Code] ❌ 原生 Enter 发送失败:', err.message);
      return false;
    }
  });

  // 原生物理文字输入：通过 Chromium 原生 IME 输入管线将文本注入聚焦元素（isTrusted=true）
  ipcMain.handle('chat-insert-text', async (event: any, { text }: any = {}) => {
    if (!assertSenderOk(event).ok) return false;
    const sender = event.sender;
    if (!sender || sender.isDestroyed()) return false;
    // 纯净模式：不聚焦、不注入。返回 false 让页面侧走 DOM 填充（不依赖键盘焦点），
    // 否则 sender.focus() 会把焦点抢到离屏网页，用户在纯净输入框打的字会串进原版输入框。
    if (isHarnessActive(event)) return false;
    try {
      if (typeof text === 'string' && typeof sender.insertText === 'function') {
        if (typeof sender.isFocused === 'function' && !sender.isFocused()) {
          try { sender.focus(); } catch (_) {}
        }
        await sender.insertText(text);
        return true;
      }
      return false;
    } catch (err: any) {
      console.error('[Cuckoo Code] ❌ 原生 insertText 失败:', err.message);
      return false;
    }
  });

  // 模拟真实鼠标事件（isTrusted=true），用于需要原生点击的站点
  // action: 'move' | 'click'；x/y 为相对视口的 CSS 像素坐标
  ipcMain.handle('simulate-mouse', async (event: any, { action, x, y }: any = {}) => {
    if (!assertSenderOk(event).ok) return false;
    const sender = event.sender;
    if (!sender || sender.isDestroyed()) return false;
    const px = Math.round(Number(x) || 0);
    const py = Math.round(Number(y) || 0);
    try {
      if (action === 'move') {
        sender.sendInputEvent({ type: 'mouseMove', x: px, y: py });
      } else {
        sender.sendInputEvent({ type: 'mouseMove', x: px, y: py });
        sender.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: 1 });
        sender.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: 1 });
      }
      return true;
    } catch (err: any) {
      console.error('[Cuckoo Code] ❌ simulate-mouse 失败:', err.message);
      return false;
    }
  });
}

export { registerRendererIpc, notifyAiTaskDone };
