/**
 * 子代理写作用域。
 *
 * 父代理派活时可以声明 files: string[]（文件或 `dir/**`）。
 * 子代理调用工具时，作用域通过 __agentWriteScope 注入参数，
 * edit / write / deleteFile 在落盘前校验；越界直接拒绝。
 *
 * 这是「防误伤」不是「防恶意」：作用域按字面路径匹配，不做符号链接
 * 真实路径解析，符号链接能力沿用现有工具行为。
 */
import path from 'node:path';
import picomatch from 'picomatch';

export const WRITE_SCOPE_PARAM = '__agentWriteScope';

/** 只读工具集合：全部命中才视为审计型子代理 */
export const READ_ONLY_TOOL_NAMES = new Set(['read', 'readLines', 'glob', 'grep']);

/** agent 声明的工具是否全部只读；未声明或空声明都按可写处理（fail-open 仅用于判断审计证据） */
export function isReadOnlyToolList(tools?: string[]): boolean {
  if (!Array.isArray(tools) || tools.length === 0) return false;
  return tools.every((name) => READ_ONLY_TOOL_NAMES.has(name));
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function normalizeOne(p: string): string {
  const posix = toPosix(p.trim());
  const absolute = path.isAbsolute(posix) ? posix : path.resolve(posix);
  const normalized = toPosix(path.normalize(absolute));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 把父代理传来的相对/绝对路径统一成绝对 glob。
 * @param projectDir 项目根目录；相对路径基于它
 * @param files 文件或 `dir/**`
 */
export function normalizeWriteScope(projectDir: string | undefined, files?: string[]): string[] | undefined {
  if (!Array.isArray(files) || files.length === 0) return undefined;
  const out: string[] = [];
  for (const raw of files) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue;
    const posix = toPosix(raw.trim());
    const absolute = path.isAbsolute(posix)
      ? posix
      : path.resolve(projectDir || process.cwd(), posix);
    out.push(normalizeOne(absolute));
  }
  return out.length > 0 ? out : undefined;
}

/** 单个目标是否落在作用域内（支持精确文件与 glob） */
export function isPathInScope(scope: string[] | undefined, absPath: string): boolean {
  if (!scope || scope.length === 0) return true;
  const target = normalizeOne(absPath);
  for (const pattern of scope) {
    if (target === pattern) return true;
    // `dir/**` 直接前缀判断，避免 picomatch 对 Windows 盘符的边界差异
    if (pattern.endsWith('/**')) {
      const root = pattern.slice(0, -3);
      if (target === root || target.startsWith(root + '/')) return true;
      continue;
    }
    try {
      if (picomatch.isMatch(target, pattern, { dot: true })) return true;
    } catch (_) {
      // 非法 glob 不放开权限
    }
  }
  return false;
}

/** 从工具参数里取作用域 */
export function readWriteScope(params: any): string[] | undefined {
  const raw = params && params[WRITE_SCOPE_PARAM];
  if (!Array.isArray(raw)) return undefined;
  const scope = raw.filter((x: any) => typeof x === 'string' && x.trim().length > 0);
  return scope.length > 0 ? scope : undefined;
}

/**
 * 写前断言：越界抛出带作用域的明确错误。
 * 未声明作用域时保持旧行为。
 */
export function assertWriteAllowed(params: any, absPath: string): void {
  const scope = readWriteScope(params);
  if (!scope) return;
  if (!isPathInScope(scope, absPath)) {
    throw new Error(`越界写入：本子代理只允许修改 ${scope.join(', ')}；拒绝 ${absPath}`);
  }
}

/**
 * 两个作用域是否重叠。
 *
 * 只做保守启发式：精确相同、`dir/**` 前缀、或一方是另一方的父目录。
 * 复杂通配符（`src/*.ts` 与 `src/a.ts`）不在这里拦截，交给运行时文件锁。
 */
export function scopesOverlap(a: string[] | undefined, b: string[] | undefined): boolean {
  if (!a || !b || a.length === 0 || b.length === 0) return false;
  for (const left of a) {
    for (const right of b) {
      if (left === right) return true;
      const leftRoot = left.endsWith('/**') ? left.slice(0, -3) : undefined;
      const rightRoot = right.endsWith('/**') ? right.slice(0, -3) : undefined;
      if (leftRoot && (right === leftRoot || right.startsWith(leftRoot + '/'))) return true;
      if (rightRoot && (left === rightRoot || left.startsWith(rightRoot + '/'))) return true;
    }
  }
  return false;
}
