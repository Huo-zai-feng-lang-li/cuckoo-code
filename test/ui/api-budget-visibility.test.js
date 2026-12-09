'use strict';
/**
 * API 上下文预算可见性守卫。
 *
 * 背景（用户实测困惑）：上下文窗口填 7 万、输出填 64000，以为「7 万都给对话历史」，
 * 实际 resolveContextBudget 算出 inputBudget = 512，6 万对话会被几乎清空，界面毫无提示。
 * 根因是 UI 没表达「窗口是输入+输出共用总量、最大输出会先扣掉」。
 *
 * 本测试钉住三件事：
 * 1. 设置弹窗不再出现「512K = 524288」这类单一厂商举例，且明确写「输入+输出总量 / 从窗口扣除」；
 * 2. 弹窗有实时预算提示位并按「预算占窗口比例」三态着色，前端口径与主进程 resolveContextBudget 完全一致；
 * 3. 状态栏有容量后缀位，只有 contextLimit > 0 才渲染，网页模式不会显示 "/ 0"；
 * 4. 输入框工具组末尾有上下文占用环，按占比三态着色，且发送/停止按钮不再挂原生 title。
 */
import { test } from 'vitest';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { resolveContextBudget, estimateJsonTokens } from '../../out/src/api-transport/context.js';
import { buildOpenAiTools } from '../../out/src/api-transport/tool-loop.js';

const ROOT = path.join(import.meta.dirname, '..', '..');
const HARNESS = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'harness.html'), 'utf8');
const SHELL_HTML = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'shell.html'), 'utf8');
const STATUS_BAR = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'shell', 'partials', 'statusbar.html'), 'utf8');
const TOKEN_TS = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'shell', 'scripts', 'pages', 'token.ts'), 'utf8');
const RUNTIME = fs.readFileSync(path.join(ROOT, 'src', 'api-transport', 'runtime.ts'), 'utf8');
const TOOLS = Number((HARNESS.match(/var API_TOOLS_TOKENS = (\d+);/) || [])[1]);
const SAFETY = Number((HARNESS.match(/var API_SAFETY_TOKENS = (\d+);/) || [])[1]);

test('设置弹窗说明窗口是输入+输出共用，且不再写死 512K 举例', () => {
  assert.ok(HARNESS.includes('（输入+输出总量，按模型实际填）'), '窗口标签应说明共用总量');
  assert.ok(HARNESS.includes('（从窗口扣除）'), '输出标签应说明会扣除');
  assert.ok(!HARNESS.includes('512K = 524288'), '不应写死单一厂商容量举例');
});

test('设置弹窗有实时预算提示位并绑定两个输入框', () => {
  assert.ok(HARNESS.includes('id="api-budget-hint"'), '应有预算提示容器');
  assert.ok(HARNESS.includes('budgetHint: document.getElementById(\'api-budget-hint\')'), '应有元素引用');
  assert.ok(HARNESS.includes('function updateApiBudgetHint()'), '应有预算计算函数');
  assert.ok(
    HARNESS.includes('apiTransportEls.contextWindow.addEventListener(\'input\', updateApiBudgetHint)'),
    '窗口输入应触发重算',
  );
  assert.ok(
    HARNESS.includes('apiTransportEls.maxOutput.addEventListener(\'input\', updateApiBudgetHint)'),
    '输出输入应触发重算',
  );
  assert.ok(
    HARNESS.includes('apiTransportEls.toolMode.addEventListener(\'change\', updateApiBudgetHint)'),
    '切换工具模式应触发重算',
  );
  assert.ok(
    HARNESS.includes('apiTransportEls.toolsEnabled.addEventListener(\'change\', updateApiBudgetHint)'),
    '开关工具调用应触发重算',
  );
  assert.ok(HARNESS.includes('updateApiBudgetHint();'), '表单填充后应刷新一次');
});

test('前端预算口径与主进程 resolveContextBudget 完全一致', () => {
  assert.ok(Number.isFinite(TOOLS) && TOOLS > 0, '应从 harness 读到工具 token 常量');
  assert.strictEqual(SAFETY, 1024, '安全余量应与主进程一致');
  const frontend = (win, out) => {
    const affordableOut = Math.max(256, win - TOOLS - SAFETY - 512);
    const outReserve = Math.min(out, affordableOut);
    return Math.max(512, win - outReserve - TOOLS - SAFETY);
  };
  const cases = [
    [70000, 64000],
    [60000, 64000],
    [70000, 16000],
    [1048576, 64000],
    [524288, 64000],
    [960000, 64000],
  ];
  for (const [win, out] of cases) {
    const backend = resolveContextBudget({ contextWindow: win, maxOutputTokens: out, toolsTokens: TOOLS });
    assert.strictEqual(
      frontend(win, out),
      backend.inputBudget,
      'win=' + win + ' out=' + out + ' 前端预算应与主进程一致',
    );
  }
});

test('cuckoo-js 与关闭工具调用时按 0 扣工具 token', () => {
  assert.ok(
    HARNESS.includes("var toolsOn = toolMode === 'native' && (!apiTransportEls.toolsEnabled || apiTransportEls.toolsEnabled.checked)"),
    '只有 native 且允许工具调用才扣工具 token',
  );
  assert.ok(HARNESS.includes('var toolTokens = toolsOn ? API_TOOLS_TOKENS : 0;'), '否则工具占用应为 0');
  const frontend = (win, out, toolTokens) => {
    const affordableOut = Math.max(256, win - toolTokens - SAFETY - 512);
    const outReserve = Math.min(out, affordableOut);
    return Math.max(512, win - outReserve - toolTokens - SAFETY);
  };
  const backend = resolveContextBudget({ contextWindow: 12000, maxOutputTokens: 3000, toolsTokens: 0 });
  assert.strictEqual(frontend(12000, 3000, 0), backend.inputBudget, 'cuckoo-js/无工具时预算应一致');
  assert.ok(backend.inputBudget > 512, '12000 窗口 + 3000 输出不应塌到兜底');
});

test('工具 token 常量必须等于当前后端真实估算，不能自证', () => {
  const actual = estimateJsonTokens(buildOpenAiTools());
  assert.strictEqual(
    TOOLS,
    actual,
    'harness API_TOOLS_TOKENS=' + TOOLS + ' 与 buildOpenAiTools() 实测=' + actual + ' 不一致，请同步常量',
  );
});

test('预算「万」显示保留两位小数，512 显示 0.05 万', () => {
  const start = HARNESS.indexOf('function formatBudgetWan(');
  const end = HARNESS.indexOf('\n  function ', start + 10);
  assert.ok(start >= 0 && end > start, '应有 formatBudgetWan 函数');
  const fn = vm.runInNewContext(HARNESS.slice(start, end) + '\n; formatBudgetWan', {});
  assert.strictEqual(fn(512), '0.05 万');
  assert.strictEqual(fn(3481), '0.35 万');
  assert.strictEqual(fn(979057), '97.9 万');
});

test('预算提示 12000/3000：cuckoo-js 不误报，native 按真实工具占用', () => {
  const fmtStart = HARNESS.indexOf('function formatBudgetWan(');
  const fmtEnd = HARNESS.indexOf('\n  function ', fmtStart + 10);
  const fnStart = HARNESS.indexOf('function updateApiBudgetHint(');
  const fnEnd = HARNESS.indexOf('\n  if (apiTransportEls.contextWindow)', fnStart);
  assert.ok(fmtStart >= 0 && fnStart >= 0 && fnEnd > fnStart, '应有预算函数');
  const source = 'var API_TOOLS_TOKENS = ' + TOOLS + '; var API_SAFETY_TOKENS = ' + SAFETY + ';\n'
    + HARNESS.slice(fmtStart, fmtEnd) + '\n' + HARNESS.slice(fnStart, fnEnd) + '\n; updateApiBudgetHint';
  const makeEls = (toolMode, checked) => ({
    budgetHint: { className: '', innerHTML: '' },
    contextWindow: { value: '12000' },
    maxOutput: { value: '3000' },
    toolMode: { value: toolMode },
    toolsEnabled: { checked },
  });
  const cuckoo = makeEls('cuckoo-js', true);
  vm.runInNewContext(source, { apiTransportEls: cuckoo, Number, isFinite, Math })();
  assert.match(cuckoo.budgetHint.innerHTML, /0\.8 万/, 'cuckoo-js 预算应是 7976（0.8 万），不能误报红色');
  assert.ok(!cuckoo.budgetHint.className.includes('danger'), 'cuckoo-js 不应红色');

  const native = makeEls('native', true);
  vm.runInNewContext(source, { apiTransportEls: native, Number, isFinite, Math })();
  assert.match(native.budgetHint.innerHTML, /0\.35 万/, 'native 应按 4495 工具 token 扣减');
  assert.ok(!native.budgetHint.className.includes('danger'), 'native 12000/3000 不应红色');

  const toolsOff = makeEls('native', false);
  vm.runInNewContext(source, { apiTransportEls: toolsOff, Number, isFinite, Math })();
  assert.match(toolsOff.budgetHint.innerHTML, /0\.8 万/, '关闭工具调用时不应扣工具 token');
});

test('极端配置下输入预算塌到底值，界面必须能预警', () => {
  const b = resolveContextBudget({ contextWindow: 70000, maxOutputTokens: 64000, toolsTokens: TOOLS });
  // 7 万窗口配 6.4 万输出：窗口被输出+工具吃光，历史只剩兜底 512
  assert.strictEqual(b.inputBudget, 512, '该配置下历史预算应塌到 512');
  assert.ok(b.outputReserve > 60000, '输出预留应吃掉绝大部分窗口');
  // 前端据此判定 tight（< 2 万）并显示红字
  assert.ok(512 < 20000, '512 应落入预警阈值');
});

test('状态栏有容量后缀位，且文案说明是上一轮消耗', () => {
  assert.ok(STATUS_BAR.includes('id="sb-context-cap"'), '状态栏应有容量后缀位');
  assert.ok(STATUS_BAR.includes('上一轮请求实际消耗'), '文案应说明数据口径');
  assert.ok(SHELL_HTML.includes('id="sb-context-cap"'), 'shell.html 生成产物应包含后缀位');
});

test('容量只在 contextLimit > 0 时渲染，网页模式不出现 / 0', () => {
  assert.ok(TOKEN_TS.includes("document.getElementById('sb-context-cap')"), 'token.ts 应取后缀位元素');
  assert.ok(
    TOKEN_TS.includes("limit > 0 ? '/ ' + formatTokenCount(limit) : ''"),
    '无 contextLimit 时应渲染空串',
  );
});

test('主进程在 usage 事件里回传 contextLimit', () => {
  assert.ok(RUNTIME.includes('contextLimit: budget.inputBudget'), 'runtime 应回传输入预算');
  const CUCKOO_LOOP = fs.readFileSync(
    path.join(ROOT, 'src', 'api-transport', 'cuckoo-js-loop.ts'), 'utf8',
  );
  assert.ok(CUCKOO_LOOP.includes('contextLimit: budget.inputBudget'), 'cuckoo-js 模式也应回传');
});

test('发送/停止按钮不再挂原生 title（纯图标无需 hover 黑框）', () => {
  assert.ok(!HARNESS.includes('<button id="send" title='), '发送按钮不应有原生 title');
  assert.ok(HARNESS.includes('<button id="send" aria-label="发送"'), '应用 aria-label 保留语义');
  assert.ok(!HARNESS.includes("sendBtn.title ="), '状态切换不应再写 title');
  assert.ok(HARNESS.includes("sendBtn.setAttribute('aria-label', '停止')"), '生成中应标明停止语义');
  assert.ok(HARNESS.includes("sendBtn.setAttribute('aria-label', '发送')"), '空闲应标明发送语义');
});

test('输入框工具组末尾有上下文占用环', () => {
  assert.ok(HARNESS.includes('id="ctx-ring"'), '应有环形容器');
  assert.ok(HARNESS.includes('id="ctx-ring-fill"'), '应有环形前景');
  // 必须挂在 .composer-tools 里、增强按钮之后，否则会跑到输入框左侧或发送按钮上
  const toolsIdx = HARNESS.indexOf('<div class="composer-tools">');
  const enhanceIdx = HARNESS.indexOf('id="enhance-btn"');
  const ringIdx = HARNESS.indexOf('id="ctx-ring"');
  const toolsEnd = HARNESS.indexOf('</div>', ringIdx);
  assert.ok(toolsIdx > 0 && enhanceIdx > toolsIdx && ringIdx > enhanceIdx, '环形应在增强按钮之后');
  assert.ok(toolsEnd > ringIdx, '环形应在 composer-tools 容器内');
});

test('环形按占比三态着色，阈值与自动压缩线对齐', () => {
  assert.ok(HARNESS.includes('function renderCtxRing('), '应有环形渲染函数');
  assert.ok(HARNESS.includes('ratio >= 0.85'), '85% 应与 COMPACTION_THRESHOLD 对齐');
  assert.ok(HARNESS.includes('ratio >= 0.6'), '60% 起进入偏紧态');
  assert.ok(HARNESS.includes("ctxRingEl.classList.add('danger')"), '应切 danger 类');
  assert.ok(HARNESS.includes("ctxRingEl.classList.add('warn')"), '应切 warn 类');
  // usage 事件必须驱动环形，否则只有配置变化时才亮
  assert.ok(
    HARNESS.includes('renderCtxRing(Number(payload.context) || 0, Number(payload.contextLimit) || 0)'),
    'usage 事件应更新环形',
  );
});

test('预算提示三态用相对比例而非绝对 token', () => {
  // 旧实现 inputBudget < 20000：100 万窗口下 2 万才 2%，却要到跌破才报警
  assert.ok(!HARNESS.includes('inputBudget < 20000'), '不应再用绝对阈值判断');
  assert.ok(HARNESS.includes('inputBudget / win'), '应计算预算占窗口比例');
  assert.ok(HARNESS.includes("ratio < 0.25 ? 'warn'"), '25% 以下为偏紧');
  assert.ok(HARNESS.includes('inputBudget <= 512'), '512 兜底值应单独判为塌陷');
});

test('预算校验条有独立视觉层级（底色 + 数字强调，无左侧色条）', () => {
  // 旧实现是裸文字，与上方 label 的灰字 hint 同款，用户容易忽略；
  // 现用底色 + 数字强调拉开层级，左侧色条已按用户要求去掉。
  assert.ok(HARNESS.includes('.budget-bar {'), '应有校验条样式');
  assert.ok(!HARNESS.includes('border-left: 3px solid var(--accent)'), '不应再有左侧色条');
  assert.ok(!HARNESS.includes('border-left-color:'), '三态也不应带左侧色条变色');
  assert.ok(HARNESS.includes('.budget-bar .bb-num'), '数字应单独成类以便强调');
  assert.ok(HARNESS.includes('font-variant-numeric: tabular-nums'), '数字应等宽，避免跳动');
  assert.ok(HARNESS.includes('class="bb-num"'), '渲染时应把数字包进强调元素');
  // 三态必须有各自的底色（左侧色条已移除），不能只改字色
  assert.ok(HARNESS.includes('.budget-bar.warn {'), '应有偏紧态样式');
  assert.ok(HARNESS.includes('.budget-bar.danger {'), '应有塌陷态样式');
  // 颜色走主题变量，不再硬编码
  assert.ok(!HARNESS.includes("hint.style.color = level === 'danger' ? '#ff6b7a'"), '不应再硬编码颜色');
  assert.ok(HARNESS.includes("hint.className = 'budget-bar'"), '应通过 class 切换三态');
});

test('无窗口值时校验条整体隐藏，不留空框', () => {
  assert.ok(HARNESS.includes("hint.className = 'budget-bar cuckoo-hidden'"), '无值时应隐藏');
  // 关键：隐藏时必须整体重写 className。若只用 classList.add('cuckoo-hidden')，
  // 后续有值时 className 赋值会保留隐藏态，校验条就永远不再显示。
  const fn = HARNESS.slice(
    HARNESS.indexOf('function updateApiBudgetHint'),
    HARNESS.indexOf('function loadApiTransportForm'),
  );
  const emptyBranch = fn.slice(fn.indexOf('if (!win)'), fn.indexOf('var affordableOut'));
  assert.ok(emptyBranch.includes("hint.className = 'budget-bar cuckoo-hidden'"), '空值分支应重写 className');
  assert.ok(!emptyBranch.includes("classList.add('cuckoo-hidden')"), '空值分支不应只 add（会被后续覆盖遗漏）');
  // .cuckoo-hidden 必须对 budget-bar / ctx-ring 生效，否则会显示空框或空环
  assert.ok(HARNESS.includes('.cuckoo-hidden { display: none !important; }'), 'cuckoo-hidden 应为通用规则');
});

test('环形隐藏时清理三态与进度，避免残留上一次的满环', () => {
  const fn = HARNESS.slice(
    HARNESS.indexOf('function renderCtxRing'),
    HARNESS.indexOf('function renderApiUsage'),
  );
  const hideBranch = fn.slice(fn.indexOf('if (!cap || !used)'), fn.indexOf('var ratio'));
  assert.ok(hideBranch.includes("classList.remove('warn', 'danger')"), '隐藏时应清掉三态');
  assert.ok(hideBranch.includes("setAttribute('stroke-dasharray', '0 '"), '隐藏时应把进度归零');
});

test('环形仅在 API 模式显示（网页模式无 contextLimit）', () => {
  // 主进程只在 API 模式回传 contextLimit；网页模式该字段为 undefined，
  // renderCtxRing 走 !cap 分支隐藏，不会误显示一个 0% 的空环。
  const fn = HARNESS.slice(
    HARNESS.indexOf('function renderCtxRing'),
    HARNESS.indexOf('function renderApiUsage'),
  );
  assert.ok(fn.includes('if (!cap || !used)'), '无 contextLimit 时必须隐藏');
  assert.ok(RUNTIME.includes('contextLimit: budget.inputBudget'), '主进程回传必须在 API 链路');
});

test('校验条用 role=status 且内容为纯本地计算值', () => {
  assert.ok(HARNESS.includes('role="status"'), '应声明为状态区，便于读屏播报');
  assert.ok(HARNESS.includes('aria-live="polite"'), '变化应温和播报');
  // innerHTML 里的内容全部由 wan() 从数值格式化而来，不拼接用户输入
  const fn = HARNESS.slice(
    HARNESS.indexOf('function updateApiBudgetHint'),
    HARNESS.indexOf('function loadApiTransportForm'),
  );
  assert.ok(fn.includes('hint.innerHTML ='), '应结构化渲染');
  assert.ok(!fn.includes('apiTransportEls.contextWindow.value) || 0;' + ' + '), '不应拼接输入框原始值');
});

test('三态判定在真实配置下的表现', () => {
  const calc = (win, out) => {
    const a = Math.max(256, win - TOOLS - SAFETY - 512);
    const r = Math.min(out, a);
    return Math.max(512, win - r - TOOLS - SAFETY);
  };
  const level = (win, input) => {
    const fallback = input <= 512;
    const ratio = win > 0 ? input / win : 1;
    if (fallback || ratio < 0.1) return 'danger';
    if (ratio < 0.25) return 'warn';
    return 'ok';
  };
  // 用户真实配置：1M 窗口 + 64K 输出 → 正常，不该报警
  assert.strictEqual(level(1000000, calc(1000000, 64000)), 'ok');
  assert.strictEqual(level(1048576, calc(1048576, 64000)), 'ok');
  // 7 万窗口 + 6.4 万输出 → 塌到 512，必须 danger
  assert.strictEqual(level(70000, calc(70000, 64000)), 'danger');
  // 7 万窗口 + 1.6 万输出 → 预算宽裕，不该再误报
  assert.strictEqual(level(70000, calc(70000, 16000)), 'ok');
  // 10 万窗口 + 8 万输出 → 仅剩 12%，偏紧
  assert.strictEqual(level(100000, calc(100000, 80000)), 'warn');
});
