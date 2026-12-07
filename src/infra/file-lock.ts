/**
 * 进程内文件写锁。
 *
 * 只包住 edit / write / deleteFile 的「读 → 改 → 写」临界区：
 * 锁持有时间是毫秒级，不覆盖模型思考或工具排队。
 *
 * Windows 文件系统大小写不敏感，key 统一 resolve + 小写，避免
 * `A.ts` / `a.ts` 被当成两把锁。
 */
import path from 'node:path';

const chains = new Map<string, Promise<void>>();
const DEFAULT_TIMEOUT_MS = 60_000;

function lockKey(absPath: string): string {
  const resolved = path.resolve(absPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 串行执行同一路径的写操作。
 * @param absPath 目标文件绝对路径
 * @param fn 读改写逻辑
 * @param timeoutMs 等锁上限；超时抛错而不是无限挂起
 */
export async function withFileLock<T>(
  absPath: string,
  fn: () => Promise<T> | T,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<T> {
  const key = lockKey(absPath);
  const previous = chains.get(key) || Promise.resolve();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  chains.set(key, tail);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`等待文件锁超时（${Math.round(timeoutMs / 1000)} 秒）: ${absPath}`));
    }, timeoutMs);
    // 不让超时计时器单独撑住事件循环
    if (timer && typeof (timer as any).unref === 'function') (timer as any).unref();
  });

  try {
    await Promise.race([previous, timeout]);
    return await fn();
  } finally {
    if (timer) clearTimeout(timer);
    release();
    if (chains.get(key) === tail) chains.delete(key);
  }
}

/** 测试钩子：清空所有锁链（生产代码不要调用） */
export function __resetFileLocksForTest(): void {
  chains.clear();
}
