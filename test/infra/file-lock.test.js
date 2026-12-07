'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { withFileLock, __resetFileLocksForTest } from '../../src/infra/file-lock.js';

function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-lock-'));
  return { dir, file: path.join(dir, name) };
}

test('同一路径的读改写串行执行，不重叠', async () => {
  __resetFileLocksForTest();
  const { file } = tmpFile('a.txt');
  const events = [];

  const first = withFileLock(file, async () => {
    events.push('first:start');
    await new Promise((r) => setTimeout(r, 40));
    events.push('first:end');
  });
  const second = withFileLock(file, async () => {
    events.push('second:start');
    events.push('second:end');
  });

  await Promise.all([first, second]);
  assert.deepEqual(events, ['first:start', 'first:end', 'second:start', 'second:end']);
});

test('不同路径可并行，不被全局锁串行', async () => {
  __resetFileLocksForTest();
  const { dir } = tmpFile('a.txt');
  const a = path.join(dir, 'a.txt');
  const b = path.join(dir, 'b.txt');
  const events = [];

  await Promise.all([
    withFileLock(a, async () => {
      events.push('a:start');
      await new Promise((r) => setTimeout(r, 30));
      events.push('a:end');
    }),
    withFileLock(b, async () => {
      events.push('b:start');
      events.push('b:end');
    }),
  ]);

  assert.ok(events.indexOf('b:start') < events.indexOf('a:end'), '不同文件不应互相等待');
});

test('等锁超时会明确报错，而不是无限挂起', async () => {
  __resetFileLocksForTest();
  const { file } = tmpFile('busy.txt');
  let release = () => {};
  const holder = withFileLock(file, () => new Promise((r) => { release = r; }));
  await new Promise((r) => setTimeout(r, 10));
  await assert.rejects(withFileLock(file, async () => {}, 20), /等待文件锁超时/);
  release();
  await holder;
});

test('Windows 大小写不同视为同一把锁', async () => {
  if (process.platform !== 'win32') return;
  __resetFileLocksForTest();
  const { file } = tmpFile('Case.txt');
  const events = [];

  await Promise.all([
    withFileLock(file, async () => {
      events.push('upper:start');
      await new Promise((r) => setTimeout(r, 30));
      events.push('upper:end');
    }),
    withFileLock(file.toLowerCase(), async () => {
      events.push('lower:start');
      events.push('lower:end');
    }),
  ]);

  assert.deepEqual(events, ['upper:start', 'upper:end', 'lower:start', 'lower:end']);
});
