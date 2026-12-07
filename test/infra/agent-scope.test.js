'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import path from 'node:path';
import {
  normalizeWriteScope,
  isPathInScope,
  scopesOverlap,
  assertWriteAllowed,
  isReadOnlyToolList,
} from '../../src/infra/agent-scope.js';

const root = process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj';

test('相对路径与 dir/** 统一成绝对作用域', () => {
  const scope = normalizeWriteScope(root, ['src/a.ts', 'test/**']);
  assert.equal(scope.length, 2);
  assert.ok(isPathInScope(scope, path.join(root, 'src/a.ts')));
  assert.ok(isPathInScope(scope, path.join(root, 'test/unit/x.test.ts')));
  assert.ok(!isPathInScope(scope, path.join(root, 'src/b.ts')));
});

test('越界写入抛出明确错误', () => {
  const scope = normalizeWriteScope(root, ['src/a.ts']);
  assert.doesNotThrow(() => assertWriteAllowed({ __agentWriteScope: scope }, path.join(root, 'src/a.ts')));
  assert.throws(
    () => assertWriteAllowed({ __agentWriteScope: scope }, path.join(root, 'src/b.ts')),
    /越界写入/
  );
});

test('未声明作用域时保持旧行为', () => {
  assert.doesNotThrow(() => assertWriteAllowed({}, path.join(root, 'anything.ts')));
});

test('作用域重叠：精确相同、目录前缀、父子关系', () => {
  assert.equal(scopesOverlap(['/p/src/a.ts'], ['/p/src/a.ts']), true);
  assert.equal(scopesOverlap(['/p/src/**'], ['/p/src/a.ts']), true);
  assert.equal(scopesOverlap(['/p/src/a.ts'], ['/p/src/**']), true);
  assert.equal(scopesOverlap(['/p/src/**'], ['/p/test/**']), false);
});

test('只读工具列表判定', () => {
  assert.equal(isReadOnlyToolList(['read', 'grep']), true);
  assert.equal(isReadOnlyToolList(['read', 'edit']), false);
  assert.equal(isReadOnlyToolList(undefined), false);
  assert.equal(isReadOnlyToolList([]), false);
});
