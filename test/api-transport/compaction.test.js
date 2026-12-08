import { test } from 'vitest';
import assert from 'node:assert';
import {
  buildExtractiveSummary,
  buildSummaryMessages,
  mergeSummaryIntoSystem,
  planCompaction,
  renderTranscript,
  SUMMARY_PREFIX,
} from '../../src/api-transport/compaction.js';
import { trimMessagesToBudget } from '../../src/api-transport/context.js';

function turn(i, chars = 6000) {
  return [
    { role: 'user', content: '旧问题' + i + '：' + '旧'.repeat(chars) },
    { role: 'assistant', content: '旧回答' + i + '：' + '答'.repeat(chars) },
  ];
}

test('未达到上下文阈值时不触发摘要', () => {
  const messages = [{ role: 'system', content: 'sys' }, ...turn(0, 100)];
  assert.equal(planCompaction(messages, { inputBudget: 100000 }), null);
});

test('达到阈值后摘要旧轮次，并保留最近原文', () => {
  const messages = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 8; i++) messages.push(...turn(i));
  const plan = planCompaction(messages, { inputBudget: 100000, keepRecentTurns: 6 });
  assert.ok(plan, '应触发摘要');
  assert.ok(plan.oldTurns >= 1);
  assert.ok(plan.recentTurns >= 1, '至少要保留最后一轮原文');
  assert.ok(plan.recentMessages.some((m) => m.role === 'user'));
  assert.ok(!plan.oldMessages.some((m) => m.role === 'system'), '旧轮次里不应混入 system');
});

/**
 * 回归：摘要“摘要后体积”曾误用 SUMMARY_OUTPUT_TOKENS(16000) 这个输出上限，
 * 导致 projected 恒大于原文 —— 小历史永不触发、大历史把最近轮次吞到不足 6 轮。
 */
test('超过 85% 阈值就必须触发摘要（不能因摘要体积估算虚高而放弃）', () => {
  // 总量约 1.4 万 tokens，明确超过 15000*0.85=12750，但远小于旧实现里恒被高估的 16000
  const messages = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 20; i++) messages.push(...turn(i, 300));
  const plan = planCompaction(messages, { inputBudget: 15000 });
  assert.ok(plan, '越过阈值后不应返回 null（旧实现会因 +16000 误判收益不足而放弃）');
});

test('摘要必须保留最近至少 6 轮原文', () => {
  for (const [turns, chars, budget] of [[30, 300, 15000], [30, 600, 32000], [30, 1000, 32000], [20, 2000, 64000]]) {
    const messages = [{ role: 'system', content: 'sys' }];
    for (let i = 0; i < turns; i++) messages.push(...turn(i, chars));
    const plan = planCompaction(messages, { inputBudget: budget });
    assert.ok(plan, `turns=${turns} chars=${chars} budget=${budget} 应触发摘要`);
    assert.ok(
      plan.recentTurns >= 6,
      `最近轮次必须 >= 6，实际 ${plan.recentTurns}（turns=${turns} chars=${chars} budget=${budget}）`,
    );
  }
});

test('总轮数刚好等于保留轮数时不压缩，避免把最近 6 轮吃到 5 轮', () => {
  const messages = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 6; i++) messages.push(...turn(i, 6000));
  assert.equal(planCompaction(messages, { inputBudget: 32000 }), null);
});

test('7 轮时只压 1 轮，最近 6 轮保留原文', () => {
  const messages = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 7; i++) messages.push(...turn(i, 6000));
  const plan = planCompaction(messages, { inputBudget: 32000 });
  assert.ok(plan, '7 轮应触发摘要');
  assert.equal(plan.oldTurns, 1);
  assert.equal(plan.recentTurns, 6);
});

test('压缩后的状态再规划返回 null，避免同一轮连续摘要', () => {
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'system', content: SUMMARY_PREFIX + '\n摘要正文', compaction: 'summary' },
  ];
  for (let i = 0; i < 6; i++) messages.push(...turn(i, 6000));
  assert.equal(planCompaction(messages, { inputBudget: 32000 }), null);
});

test('单轮超大消息没有旧轮可摘要时不硬拆', () => {
  const messages = [{ role: 'system', content: 'sys' }, ...turn(0, 60000)];
  assert.equal(planCompaction(messages, { inputBudget: 10000 }), null);
});

test('摘要请求包含已有摘要，合并时只留一条 system 在前', () => {
  const messages = [{ role: 'system', content: 'sys' }, ...turn(0), ...turn(1), ...turn(2), ...turn(3), ...turn(4), ...turn(5), ...turn(6), ...turn(7)];
  const plan = planCompaction(messages, { inputBudget: 1000, keepRecentTurns: 1 });
  assert.ok(plan);
  plan.previousSummary = '上一版摘要：保留了 b.ts';
  const request = buildSummaryMessages(plan, 131072);
  assert.equal(request[0].role, 'system');
  assert.equal(request[1].role, 'user');
  assert.match(request[1].content, /上一版摘要/);
  assert.match(request[1].content, /较早对话原文/);

  const merged = mergeSummaryIntoSystem([
    { role: 'system', content: '基础提示词' },
    { role: 'system', content: SUMMARY_PREFIX + '\n摘要正文', compaction: 'summary' },
    { role: 'user', content: '最近问题' },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].role, 'system');
  assert.match(merged[0].content, /基础提示词/);
  assert.match(merged[0].content, /摘要正文/);
  assert.equal(merged[1].role, 'user');
});

test('摘要输入超长时截断工具输出而不是把请求撑爆', () => {
  const messages = [
    { role: 'user', content: '看日志' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'x'.repeat(50000) },
    { role: 'user', content: '继续' },
    { role: 'assistant', content: 'ok' },
  ];
  const text = renderTranscript(messages, 500);
  assert.ok(text.length < 20000, '不能原样塞入 5 万字符工具输出');
  assert.match(text, /已截断|省略/);
});

test('模型摘要失败时本地抽取仍保留路径和命令', () => {
  const messages = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 8; i++) messages.push(...turn(i));
  messages[1].content += ' 修改 D:\\work\\src\\runtime.ts';
  messages[2].content += ' 执行 npm run typecheck 验证';
  const plan = planCompaction(messages, { inputBudget: 100000, keepRecentTurns: 1 });
  assert.ok(plan);
  const text = buildExtractiveSummary(plan);
  assert.match(text, /本地抽取摘要/);
  assert.match(text, /D:\\work\\src\\runtime\.ts/);
  assert.match(text, /npm run typecheck/);
  assert.ok(text.length <= 12000);
});

test('按预算裁剪时保留基础 system 与摘要 system', () => {
  const messages = [
    { role: 'system', content: '基础提示词' },
    { role: 'system', content: SUMMARY_PREFIX + '\n摘要正文', compaction: 'summary' },
    ...turn(0, 5000),
  ];
  const out = trimMessagesToBudget(messages, 100);
  assert.equal(out[0].content, '基础提示词');
  assert.equal(out[1].role, 'system');
  assert.equal(out[1].compaction, 'summary');
});
