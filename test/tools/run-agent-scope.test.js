'use strict';
import { test } from 'vitest';
import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { RunAgentsTool, injectAgentRunner } from '../../src/tools/impl/run-agent.js';
import { setWorkspaceTrust } from '../../src/infra/workspace-trust.js';

function projectWithAgents() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuckoo-agents-'));
  const agentsDir = path.join(dir, '.cuckoo', 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  const writeAgent = (name, tools) => {
    fs.writeFileSync(path.join(agentsDir, name + '.md'), [
      '---',
      'name: ' + name,
      'description: test agent ' + name,
      'tools: ' + tools,
      '---',
      '你是测试代理。',
    ].join('\n'), 'utf-8');
  };
  writeAgent('writer-a', 'read, edit');
  writeAgent('writer-b', 'read, edit');
  writeAgent('reviewer', 'read, grep');
  setWorkspaceTrust(dir, 'session');
  return dir;
}

test('runAgents 并行写任务未声明 files 时拒绝', async () => {
  const dir = projectWithAgents();
  injectAgentRunner(async () => 'ok');
  const tool = new RunAgentsTool();
  const r = await tool.execute({
    tasks: [
      { name: 'writer-a', task: '改 A' },
      { name: 'writer-b', task: '改 B' },
    ],
    projectDir: dir,
    currentWindowId: 1,
  });
  assert.equal(r.success, false);
  assert.match(String(r.error), /必须声明 files/);
});

test('runAgents 同批次写作用域重叠时拒绝', async () => {
  const dir = projectWithAgents();
  let calls = 0;
  injectAgentRunner(async () => { calls++; return 'ok'; });
  const tool = new RunAgentsTool();
  const r = await tool.execute({
    tasks: [
      { name: 'writer-a', task: '改 A', files: ['src/a.ts'] },
      { name: 'writer-b', task: '改 B', files: ['src/a.ts'] },
    ],
    projectDir: dir,
    currentWindowId: 1,
  });
  assert.equal(r.success, false);
  assert.match(String(r.error), /写作用域重叠/);
  assert.equal(calls, 0);
});

test('runAgents 不同写作用域并行执行并透传 files', async () => {
  const dir = projectWithAgents();
  const calls = [];
  injectAgentRunner(async ({ agent, files }) => {
    calls.push({ name: agent.name, files });
    return 'ok:' + agent.name;
  });
  const tool = new RunAgentsTool();
  const r = await tool.execute({
    tasks: [
      { name: 'writer-a', task: '改 A', files: ['src/a.ts'] },
      { name: 'writer-b', task: '改 B', files: ['src/b.ts'] },
    ],
    projectDir: dir,
    currentWindowId: 1,
  });
  assert.equal(r.success, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.files), [['src/a.ts'], ['src/b.ts']]);
  assert.ok(r.data.includes('ok:writer-a'));
  assert.ok(r.data.includes('ok:writer-b'));
});

test('runAgents 写任务 + 只读审计可以不带 files', async () => {
  const dir = projectWithAgents();
  const calls = [];
  injectAgentRunner(async ({ agent, files }) => {
    calls.push({ name: agent.name, files });
    return 'ok:' + agent.name;
  });
  const tool = new RunAgentsTool();
  const r = await tool.execute({
    tasks: [
      { name: 'writer-a', task: '改 A' },
      { name: 'reviewer', task: '审计 A' },
    ],
    projectDir: dir,
    currentWindowId: 1,
  });
  assert.equal(r.success, true);
  assert.equal(calls.length, 2);
  assert.equal(calls.find((c) => c.name === 'reviewer').files, undefined);
});
