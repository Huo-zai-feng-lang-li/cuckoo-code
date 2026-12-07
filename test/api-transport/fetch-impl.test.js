'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import { apiFetch } from '../../src/api-transport/fetch-impl.js';

test('非 Electron 环境回退到 globalThis.fetch', () => {
  const fn = apiFetch();
  assert.equal(typeof fn, 'function');
  assert.equal(fn, globalThis.fetch);
});
