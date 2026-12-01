/**
 * P8 上下文管理的校验（不需要数据库）。
 *
 * 钉住四类事：
 * 1. 窗口从哪来：手填 > 定价目录 > 保守默认，且手填不会被目录覆盖；
 * 2. 预算怎么算：输出预留不超窗口 40%，小窗口被抬起、超大窗口被夹住，
 *    工具结果上限与消息条数随窗口缩放且落在合理区间；
 * 3. 历史怎么装箱：预算内原样带、超预算压成摘要、最近一轮自己超预算时 squeeze，
 *    任何时候都不能出现孤立的 tool 消息（那会让请求直接 400）；
 * 4. 引擎契约：预算真的传给了 agent-core，窗口变了必须重建引擎。
 *
 * 目录部分要联网，拉不到就打印 SKIP 而不是失败 —— 与 ai-pricing 的降级策略一致。
 *
 * 用法：node scripts/verify-p8-context.mjs（先 pnpm build-server；不需要数据库）
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  ASSUMED_CONTEXT_WINDOW,
  MAX_CONTEXT_WINDOW,
  MIN_CONTEXT_WINDOW,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateTokens,
  formatTokenCount,
  packHistory,
  planContext,
  resolveContextWindow,
  textOf,
} = require('../dist/server/service/ai-context.js');
const { ensureCatalog, getCatalogStatus } = require('../dist/server/service/ai-pricing.js');
const { AIService } = require('../dist/server/service/ai.service.js');

let pass = 0;
let fail = 0;
let skip = 0;
function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  PASS  ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${name}${extra ? ' -> ' + extra : ''}`);
  }
}
function skipped(name, why) {
  skip += 1;
  console.log(`  SKIP  ${name}（${why}）`);
}
function section(title) {
  console.log(`\n== ${title} ==`);
}

// ------------------------------------------------------------
// 构造真实形状的历史：assistant(tool_calls) + tool 结果必须成对
// ------------------------------------------------------------
function turn(index, { outputChars = 400, marker = 'svc' } = {}) {
  const callId = `call_${index}`;
  const output = `[${marker}${index}] ${'x'.repeat(Math.max(0, outputChars))}`;
  return [
    { role: 'user', content: `第 ${index} 轮：看一下 ${marker}${index} 的状态` },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: callId,
        type: 'function',
        function: { name: 'execute_command', arguments: JSON.stringify({ command: `systemctl status ${marker}${index}` }) },
      }],
    },
    { role: 'tool', tool_call_id: callId, content: output },
  ];
}

/** 配对完整性：每个 tool 都能找到发起它的 assistant，每个 tool_call 都有结果 */
function pairsBalanced(messages) {
  const pending = new Set();
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const call of message.tool_calls || []) pending.add(call.id);
      continue;
    }
    if (message.role === 'tool') {
      if (!pending.has(message.tool_call_id)) return false;
      pending.delete(message.tool_call_id);
    }
  }
  return pending.size === 0;
}

// ============================================================
section('一、窗口来源：手填 > 目录 > 保守默认');
// ============================================================
const manual = resolveContextWindow({ contextWindow: 200_000, provider: 'openai', model: 'gpt-4o' });
check('手填生效且来源是 manual', manual.source === 'manual' && manual.window === 200_000, JSON.stringify(manual));

const tiny = resolveContextWindow({ contextWindow: 500 });
check('手填低于 1k 视为未填（不拿脏数据算预算）', tiny.source !== 'manual', JSON.stringify(tiny));

const capped = resolveContextWindow({ contextWindow: 9_000_000 });
check('手填超过上限被夹到 MAX_CONTEXT_WINDOW',
  capped.source === 'manual' && capped.window === MAX_CONTEXT_WINDOW, JSON.stringify(capped));

const blank = resolveContextWindow({ contextWindow: null, provider: '', model: '' });
check('没有窗口也没有目录条目时用保守默认值',
  blank.source === 'assumed' && blank.window === ASSUMED_CONTEXT_WINDOW, JSON.stringify(blank));

const ready = await Promise.race([
  ensureCatalog({ wait: true }),
  new Promise((resolve) => setTimeout(() => resolve(false), 4000)),
]);
if (ready && getCatalogStatus().available) {
  const fromCatalog = resolveContextWindow({ provider: 'openai', model: 'gpt-4o' });
  check('目录命中时来源是 catalog 且窗口是正数',
    fromCatalog.source === 'catalog' && fromCatalog.window >= 1000, JSON.stringify(fromCatalog));
  const manualWins = resolveContextWindow({ contextWindow: 6000, provider: 'openai', model: 'gpt-4o' });
  check('手填优先于目录推断（用户修正过的不该被目录改回去）',
    manualWins.source === 'manual' && manualWins.window === 6000, JSON.stringify(manualWins));
} else {
  skipped('目录推断窗口', '拉不到定价目录');
}

// ============================================================
section('二、预算：按窗口缩放且留出输出空间');
// ============================================================
const p32 = planContext(32_768);
check('32k：窗口 = 输出预留 + 历史预算',
  p32.window === 32_768 && p32.reserveForOutput + p32.maxContextTokens === p32.window,
  JSON.stringify(p32));
check('32k：历史预算不会把窗口吃干', p32.maxContextTokens > 20_000, `maxContext=${p32.maxContextTokens}`);

const p200 = planContext(200_000);
check('200k 的历史预算至少是 32k 的 6 倍',
  p200.maxContextTokens > p32.maxContextTokens * 6, `${p200.maxContextTokens} vs ${p32.maxContextTokens}`);
check('窗口越大，单条工具结果上限越高', p200.maxToolOutput > p32.maxToolOutput, `${p200.maxToolOutput} vs ${p32.maxToolOutput}`);
check('窗口越大，保留的消息条数越多', p200.maxMessages > p32.maxMessages, `${p200.maxMessages} vs ${p32.maxMessages}`);

const pSmall = planContext(1000);
check('小窗口被抬到 MIN_CONTEXT_WINDOW', pSmall.window === MIN_CONTEXT_WINDOW, JSON.stringify(pSmall));
check('抬起来之后历史预算仍为正', pSmall.maxContextTokens > 0, `maxContext=${pSmall.maxContextTokens}`);

const pHuge = planContext(10_000_000);
check('超大窗口被夹到 MAX_CONTEXT_WINDOW', pHuge.window === MAX_CONTEXT_WINDOW, JSON.stringify(pHuge));

const pGreedy = planContext(16_000, 32_000);
check('maxTokens 填得比窗口还大时，输出预留不超过窗口 40%',
  pGreedy.reserveForOutput === Math.floor(16_000 * 0.4) && pGreedy.maxContextTokens > 0,
  JSON.stringify(pGreedy));

check('单条工具结果上限落在 [4000, 32000]',
  [p32, p200, pSmall, pGreedy].every((p) => p.maxToolOutput >= 4000 && p.maxToolOutput <= 32_000),
  [p32, p200, pSmall, pGreedy].map((p) => p.maxToolOutput).join(','));
check('消息条数上限落在 [50, 400]',
  [p32, p200, pSmall, pGreedy].every((p) => p.maxMessages >= 50 && p.maxMessages <= 400),
  [p32, p200, pSmall, pGreedy].map((p) => p.maxMessages).join(','));

// ============================================================
section('三、token 估算：口径保守、可复算');
// ============================================================
check('空串是 0', estimateTokens('') === 0);
check('英文 4 字符约 1 token', estimateTokens('abcd') === 1 && estimateTokens('abcdefgh') === 2,
  `${estimateTokens('abcd')}/${estimateTokens('abcdefgh')}`);
check('中文按 1 token/字（保守上界）', estimateTokens('两只黄鹂') === 4, `got=${estimateTokens('两只黄鹂')}`);
check('中英混排向上取整', estimateTokens('中a') === 2, `got=${estimateTokens('中a')}`);
check('单条消息带 4 token 的 role 开销',
  estimateMessageTokens({ role: 'user', content: 'hi' }) === 4 + estimateTokens('user') + 1,
  `got=${estimateMessageTokens({ role: 'user', content: 'hi' })}`);
check('多模态只算文本段',
  textOf([{ type: 'text', text: 'disk full' }, { type: 'image_url', image_url: { url: 'x' } }]) === 'disk full');
check('多条求和等于逐条相加',
  estimateMessagesTokens(turn(1)) === turn(1).reduce((sum, m) => sum + estimateMessageTokens(m), 0));
check('格式化：k / M 两个量级',
  formatTokenCount(999) === '999' && formatTokenCount(12_300) === '12.3k'
  && formatTokenCount(200_000) === '200k' && formatTokenCount(2_000_000) === '2M',
  [formatTokenCount(999), formatTokenCount(12_300), formatTokenCount(200_000), formatTokenCount(2_000_000)].join(','));

// ============================================================
section('四、历史装箱：预算内原样、超预算压摘要、绝不孤立 tool');
// ============================================================
const empty = packHistory([], 4000);
check('空历史返回空装箱',
  empty.recent.length === 0 && empty.tokens === 0 && empty.compacted === false && empty.summary === '');

const shortHistory = [...turn(1), ...turn(2)];
const short = packHistory(shortHistory, 8000);
check('预算内不压缩、摘要为空', short.compacted === false && short.summary === '' && short.collapsed === 0);
check('预算内消息原样保留', short.recent.length === shortHistory.length && pairsBalanced(short.recent));
check('预算内的 token 计数就是原始值',
  short.tokens === estimateMessagesTokens(shortHistory), `${short.tokens} vs ${estimateMessagesTokens(shortHistory)}`);

const fatTool = packHistory(turn(9, { outputChars: 20_000 }), 100_000, 8000);
const fatContent = String(fatTool.recent.find((m) => m.role === 'tool').content);
check('预算内的超长工具结果按 maxToolChars 首尾截断',
  fatContent.includes('characters omitted to fit the context window') && fatContent.length < 20_000,
  `len=${fatContent.length}`);
check('截断保留开头与结尾',
  fatContent.startsWith('[svc9]') && fatContent.slice(-20) === 'x'.repeat(20), fatContent.slice(-40));

const longHistory = Array.from({ length: 14 }, (_, i) => turn(i + 1, { outputChars: 3000 })).flat();
const LONG_BUDGET = 4000;
const packed = packHistory(longHistory, LONG_BUDGET, 8000);
check('超预算时发生压缩', packed.compacted === true && packed.collapsed > 0, JSON.stringify({
  compacted: packed.compacted, collapsed: packed.collapsed,
}));
check('压缩后仍有摘要（不是把历史直接丢掉）', packed.summary.length > 0 && packed.summary.includes('用户:'));
check('摘要保留了最早那轮（先发生的事本身就是上下文）', packed.summary.includes('第 1 轮'), packed.summary.slice(0, 80));
check('recent 从 user 开始（不切开一轮对话）', packed.recent[0].role === 'user', packed.recent[0].role);
check('recent 里的 tool 与 tool_calls 完全配对（否则请求会 400）', pairsBalanced(packed.recent));
check('recent 保留了最近那轮', packed.recent.some((m) => m.role === 'user' && m.content.includes('第 14 轮')));
check('recent 本身装进了 recent 预算（摘要另算，最多占 25%）',
  estimateMessagesTokens(packed.recent) <= LONG_BUDGET * 0.75,
  `recent=${estimateMessagesTokens(packed.recent)}`);
check('装箱后的 token 不超过预算（允许最后一组略微溢出）',
  packed.tokens <= LONG_BUDGET * 1.2, `tokens=${packed.tokens} budget=${LONG_BUDGET}`);

const squeezeHistory = turn(1, { outputChars: 200_000 });
const squeezed = packHistory(squeezeHistory, 1000, 8000);
const squeezedTool = String(squeezed.recent.find((m) => m.role === 'tool').content);
check('最近一轮自己就超预算时仍然返回这一轮（不返回空历史）',
  squeezed.recent.length === squeezeHistory.length && squeezed.compacted === true);
check('这时没有更早历史可压，摘要为空', squeezed.summary === '' && squeezed.collapsed === 0);
check('工具结果被 squeeze 到预算的四分之一',
  squeezedTool.length <= Math.max(400, Math.floor(1000 / 4)) + 120, `len=${squeezedTool.length}`);
check('squeeze 后配对依然完整', pairsBalanced(squeezed.recent));

const noSummaryRoom = packHistory(Array.from({ length: 8 }, (_, i) => turn(i + 1, { outputChars: 4000 })).flat(), 2000, 8000);
check('预算很小时也优先保住最近一轮', noSummaryRoom.recent.length > 0 && pairsBalanced(noSummaryRoom.recent));

// ============================================================
section('五、引擎契约：预算真的传下去了');
// ============================================================
const OWNER = 'verify-p8-owner';
const profile = {
  id: 'p8-profile',
  label: 'P8',
  enabled: true,
  provider: 'openai',
  apiKey: 'sk-verify-fake',
  baseUrl: '',
  model: 'gpt-4o',
  contextWindow: 200_000,
};
const service = new AIService();
// 直接塞进配置缓存：getEngine 只认 ensureProfiles 的结果，不碰 DB
service.profiles.set(OWNER, new Map([[profile.id, profile]]));

const first = await service.getEngine(OWNER, profile, 'term-1');
check('getEngine 返回引擎、预算与窗口来源',
  !!first && !!first.engine && !!first.plan && first.source === 'manual', JSON.stringify(first?.source));
check('contextBudget.maxContextTokens 就是这份配置的预算',
  first.engine.config.contextBudget?.maxContextTokens === first.plan.maxContextTokens,
  `${first.engine.config.contextBudget?.maxContextTokens} vs ${first.plan.maxContextTokens}`);
check('contextBudget.maxToolOutput 同步传给引擎',
  first.engine.config.contextBudget?.maxToolOutput === first.plan.maxToolOutput,
  `${first.engine.config.contextBudget?.maxToolOutput} vs ${first.plan.maxToolOutput}`);
check('maxMessages 传的是顶层字段而不是 contextBudget',
  first.engine.config.maxMessages === first.plan.maxMessages
  && first.engine.config.contextBudget?.maxMessages === undefined,
  `${first.engine.config.maxMessages} vs ${first.plan.maxMessages}`);

const again = await service.getEngine(OWNER, profile, 'term-1');
check('同一配置重复取复用同一个引擎', again.engine === first.engine);

// key 尾部格式不能变：stopAgent / clearHistory 是按 `:chatId` 后缀找引擎的
check('引擎缓存 key 以 `:chatId` 结尾',
  [...service.engines.keys()].every((key) => key.endsWith(':term-1')),
  [...service.engines.keys()].join(','));

const narrowed = { ...profile, contextWindow: 32_000 };
const rebuilt = await service.getEngine(OWNER, narrowed, 'term-1');
check('窗口变了必须重建引擎（构造时固化的预算不会自己更新）', rebuilt.engine !== first.engine);
check('重建后预算按新窗口算',
  rebuilt.plan.maxContextTokens < first.plan.maxContextTokens
  && rebuilt.engine.config.contextBudget.maxContextTokens === rebuilt.plan.maxContextTokens,
  `${rebuilt.plan.maxContextTokens} vs ${first.plan.maxContextTokens}`);

const back = await service.getEngine(OWNER, profile, 'term-1');
check('窗口改回原值时也重建（指纹变了就换，不做双向缓存）', back.engine !== rebuilt.engine);

// ============================================================
section('六、钩子：把 agent-core 的 800 字占位换成装箱结果');
// ============================================================
const hooks = service.buildHooks(OWNER, 'term-1');
const inject = hooks.find((h) => h.name === 'inject-packed-history');
check('注册了 before_prompt_build 钩子', !!inject && inject.event === 'before_prompt_build',
inject?.event || '(missing)');

/** engine 在历史非空时固定生成这一对 + 当前消息 */
function promptOf() {
  return [
    { role: 'user', content: '<conversation_history>\n用户: 旧的一切都被压成两行\n</conversation_history>' },
    { role: 'assistant', content: '好的，我已了解之前的对话内容。请告诉我您现在的需求。' },
    { role: 'user', content: '当前这句' },
  ];
}
function runOf(packed) {
  return {
    ownerId: OWNER, chatId: 'chat-hook', plan: first.plan, source: 'manual', packed, modelLabel: 'P8',
  };
}

const hookPacked = packHistory([...turn(1), ...turn(2)], 100_000, 8000);
service.activeRuns.set(`${OWNER}:chat-hook`, runOf(hookPacked));
const injected = promptOf();
await inject.handler({ iteration: 1, sessionId: 'chat-hook', messages: injected });
check('占位对被换成了真实消息',
  injected.length === hookPacked.recent.length + 1
  && !injected.some((m) => typeof m.content === 'string' && m.content.includes('旧的一切都被压成两行')),
  `len=${injected.length}`);
check('换进去的工具往返仍然成对',
  pairsBalanced(injected.slice(0, -1)) && injected[injected.length - 1].content === '当前这句');

const secondIteration = promptOf();
await inject.handler({ iteration: 2, sessionId: 'chat-hook', messages: secondIteration });
check('只在第一次迭代注入（后面几轮已含本轮原生往返）',
  secondIteration[0].content.includes('旧的一切都被压成两行'));

const noRun = promptOf();
await inject.handler({ iteration: 1, sessionId: 'chat-no-run', messages: noRun });
check('没有运行态时不动 prompt（宁可少注入也不乱注入）',
  noRun[0].content.includes('旧的一切都被压成两行'));

const compactedForHook = packHistory(
  Array.from({ length: 12 }, (_, i) => turn(i + 1, { outputChars: 3000 })).flat(),
  3000,
  8000,
);
service.activeRuns.set(`${OWNER}:chat-hook`, runOf(compactedForHook));
const injectedCompacted = promptOf();
await inject.handler({ iteration: 1, sessionId: 'chat-hook', messages: injectedCompacted });
check('压缩过时先放摘要对，再放最近的原文',
  compactedForHook.summary.length > 0
  && String(injectedCompacted[0].content).startsWith('<conversation_history>')
  && injectedCompacted[1].role === 'assistant'
  && injectedCompacted[2].role === 'user',
  `first=${String(injectedCompacted[0].content).slice(0, 30)}`);
check('摘要对 + 原文 + 当前消息，配对依然完整',
  injectedCompacted.length === compactedForHook.recent.length + 3
  && pairsBalanced(injectedCompacted.slice(2, -1)));
service.activeRuns.clear();

console.log('\n================================');
console.log(`  PASS ${pass} / ${pass + fail}`);
console.log(`  FAIL ${fail}`);
if (skip) console.log(`  SKIP ${skip}`);
console.log('================================');
process.exit(fail === 0 ? 0 : 1);
