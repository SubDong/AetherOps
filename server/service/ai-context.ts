/**
 * 上下文预算与历史装箱。
 *
 * 为什么需要这一层：
 * agent-core 的预算是构造引擎时固定的，不传就一律 100000；而它给模型的历史
 * （engine.buildHistoryMessages）无论多长都会被压成 HISTORY_SUMMARY_CHAR_LIMIT = 800
 * 字符 —— 工具结果只剩 150 字、助手正文只剩 150 字。所以在那个层之上，多轮对话
 * 到第二轮就"忘"了上一轮跑了什么命令、输出了什么。
 *
 * 这里做两件事，都是纯函数，可以被脚本直接断言：
 * 1) 按模型窗口算出这份配置该给上下文多少预算（planContext）；
 * 2) 把真实历史按预算装箱：最近若干轮保留原生消息，更早的压成一段结构化摘要
 *    （packHistory）。原生消息能保住 tool_call / tool 结果的配对，模型看到的
 *    就是「真的发生了什么」，而不是别人转述的一句话。
 *
 * 估算口径刻意偏保守：中日韩字符按 1 token/字、其余按 4 字符/token。cl100k 对
 * 中文实际切得比这更碎，但装箱只决定"装多少"，留出余量比算准更重要；
 * agent-core 自己那份计数（tiktoken 精确值）仍在管「超没超预算」。
 */
import { lookupContextLength } from './ai-pricing';

/** 目录查不到窗口时的保守默认值：宁可少装，也不要把 32k 的端点打爆 */
export const ASSUMED_CONTEXT_WINDOW = 32_768;
/** 再小的窗口也留出可用空间；低于这个值的模型基本没法做 Agent */
export const MIN_CONTEXT_WINDOW = 4_096;
/** 上限：目前最大的商用窗口是 2M 量级，留一倍余量挡住脏数据 */
export const MAX_CONTEXT_WINDOW = 4_000_000;

/** 一条消息最小结构：只要这几个字段，不绑定 agent-core 的 Message 类型 */
export interface ChatMessageLike {
  role: string;
  content?: any;
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
  tool_call_id?: string;
  name?: string;
}

export interface ContextPlan {
  /** 模型声明的窗口 */
  window: number;
  /** 交给 agent-core 当历史预算（已扣掉输出预留） */
  maxContextTokens: number;
  /** 单条工具结果的上限，按窗口比例缩放 */
  maxToolOutput: number;
  /** 历史消息条数上限，按窗口缩放（引擎内部是硬截断） */
  maxMessages: number;
  /** 给本轮输出预留的 token */
  reserveForOutput: number;
}

export type WindowSource = 'manual' | 'catalog' | 'assumed';

export interface WindowResolution {
  window: number;
  source: WindowSource;
}

const CJK = /[\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

/**
 * 文本 token 估算。
 *
 * 中日韩字符按 1 token/字（保守上界），其余按 4 字符/token。英文与代码的
 * cl100k 实测约 3.5~4.2 字符/token，取 4 略保守；中文实际约 1.2~1.5 token/字，
 * 取 1 偏乐观 —— 但装箱之后还有 planContext 的输出预留与引擎自己的 70% 系数兜底。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) if (CJK.test(ch)) cjk += 1;
  const rest = text.length - cjk;
  return Math.ceil(cjk + rest / 4);
}

/** 消息内容的文本形态：字符串原样，多模态只取文本段 */
export function textOf(content: any): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (typeof part === 'string' ? part : (part?.type === 'text' ? part.text || '' : '')))
      .filter(Boolean)
      .join('\n');
  }
  return String(content);
}

/** 单条消息的 token 估算：每条 4 token 的 role/分隔开销，与 agent-core 的算法对齐 */
export function estimateMessageTokens(message: ChatMessageLike): number {
  let total = 4 + estimateTokens(message.role || '');
  total += estimateTokens(textOf(message.content));
  for (const call of message.tool_calls || []) {
    total += estimateTokens(call?.function?.name || '');
    total += estimateTokens(call?.function?.arguments || '');
  }
  if (message.name) total += estimateTokens(message.name);
  return total;
}

export function estimateMessagesTokens(messages: ChatMessageLike[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

/**
 * 按窗口算预算。
 *
 * 输出预留取 maxTokens，但不超过窗口的 40%、不低于 2048 —— 有些配置把
 * maxTokens 填成 32000 而窗口只有 16k，直接照抄会让历史预算变成负数。
 * maxToolOutput 按窗口的 12% 缩放：32k 窗口下约 4k（一条 `ls -l` 的量级），
 * 200k 窗口下 24k，再大的单条结果本来也该走 offload 而不是塞进 prompt。
 */
export function planContext(window: number, maxOutput?: number | null): ContextPlan {
  const safeWindow = Math.min(MAX_CONTEXT_WINDOW, Math.max(MIN_CONTEXT_WINDOW, Math.floor(window || ASSUMED_CONTEXT_WINDOW)));
  const requested = Math.floor(Number(maxOutput) || 4096);
  const reserveForOutput = Math.min(Math.max(requested, 2048), Math.floor(safeWindow * 0.4));
  const maxContextTokens = Math.max(MIN_CONTEXT_WINDOW / 2, safeWindow - reserveForOutput);
  const maxToolOutput = Math.min(32000, Math.max(4000, Math.floor(maxContextTokens * 0.12)));
  // 消息条数上限：窗口越大越该多留几轮原文；50 是对 32k 窗口合适的值
  const maxMessages = Math.min(400, Math.max(50, Math.floor(maxContextTokens / 2000)));
  return { window: safeWindow, maxContextTokens, maxToolOutput, maxMessages, reserveForOutput };
}

/**
 * 这套配置的窗口从哪来：手填 > 定价目录 > 保守默认。
 *
 * 手填优先，且不再被推断覆盖 —— 与 cost_tier 的 manual/auto 语义一致：
 * 用户修正过的值不该被一次目录刷新悄悄改回去。
 */
export function resolveContextWindow(input: {
  contextWindow?: number | null;
  provider?: string;
  model?: string;
}): WindowResolution {
  const manual = Math.floor(Number(input.contextWindow) || 0);
  if (manual >= 1000) {
    return { window: Math.min(MAX_CONTEXT_WINDOW, manual), source: 'manual' };
  }
  const fromCatalog = lookupContextLength(input.provider || '', input.model || '');
  if (fromCatalog && fromCatalog >= 1000) {
    return { window: Math.min(MAX_CONTEXT_WINDOW, fromCatalog), source: 'catalog' };
  }
  return { window: ASSUMED_CONTEXT_WINDOW, source: 'assumed' };
}

export interface PackedHistory {
  /**
   * 更早的对话压成的这一段文本（已含在 recent 之前的 system/user 消息里由调用方注入）。
   * 空字符串表示整段历史都在预算内，没有发生压缩。
   */
  summary: string;
  /** 原样保留的最近消息：第一条必是 user，且不会留下孤立的 tool 消息 */
  recent: ChatMessageLike[];
  /** 装箱后的大致 token（recent + summary） */
  tokens: number;
  /** 被压进摘要的历史消息条数 */
  collapsed: number;
  /** 是否发生了压缩 */
  compacted: boolean;
}

/** 单条 tool 结果在原生消息里保留的最大字符数：头 60% + 尾 40% */
function trimToolContent(content: any, maxChars: number): any {
  const text = textOf(content);
  if (!text || text.length <= maxChars) return content;
  const head = Math.max(200, Math.floor(maxChars * 0.6));
  const tail = Math.max(100, maxChars - head);
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n\n... [${omitted} characters omitted to fit the context window] ...\n\n${text.slice(-tail)}`;
}

/** 工具调用摘要：参数只留前 60 字，避免把一整段脚本塞进摘要 */
function describeToolCall(call: { function?: { name?: string; arguments?: string } }): string {
  const name = call?.function?.name || 'tool';
  const raw = call?.function?.arguments || '';
  let args = raw;
  try {
    const parsed = JSON.parse(raw);
    args = Object.entries(parsed)
      .slice(0, 3)
      .map(([key, value]) => {
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        return `${key}=${text.length > 60 ? `${text.slice(0, 60)}…` : text}`;
      })
      .join(', ');
  } catch {
    args = raw.length > 60 ? `${raw.slice(0, 60)}…` : raw;
  }
  return `${name}(${args})`;
}

/**
 * 把早期历史压成结构化文本。
 *
 * 逐条留「谁说了什么、调了什么工具、结果开头是什么」，而不是让模型自己猜。
 * 顺序保持原样：摘要里的先后关系本身就是上下文（先失败、再换方案）。
 */
export function renderHistorySummary(messages: ChatMessageLike[], limitTokens = 2000): string {
  const lines: string[] = [];
  for (const message of messages) {
    const role = message.role;
    const text = textOf(message.content).replace(/\s+/g, ' ').trim();
    if (role === 'user') {
      lines.push(`用户: ${text.length > 240 ? `${text.slice(0, 240)}…` : text}`);
      continue;
    }
    if (role === 'assistant') {
      const calls = (message.tool_calls || []).map(describeToolCall);
      const body = text.length > 200 ? `${text.slice(0, 200)}…` : text;
      if (body) lines.push(`助手: ${body}`);
      if (calls.length) lines.push(`  [调用] ${calls.join('; ')}`);
      continue;
    }
    if (role === 'tool') {
      const body = text.length > 200 ? `${text.slice(0, 200)}…` : text;
      lines.push(`  [结果] ${body || '(empty)'}`);
    }
  }
  const joined = lines.join('\n');
  if (estimateTokens(joined) <= limitTokens) return joined;
  // 超预算：保留开头（最初的意图）与结尾（最近的结论），中间省略
  const budgetChars = Math.max(400, limitTokens * 2);
  const head = Math.floor(budgetChars * 0.35);
  const tail = budgetChars - head;
  return `${joined.slice(0, head)}\n...[较早历史已省略]...\n${joined.slice(-tail)}`;
}

/**
 * 历史装箱。
 *
 * 规则：
 * - 从最近往前按「user 轮」成组装；不切开一个 user 轮，保证 assistant(tool_calls)
 *   与 tool 结果永远配对完整 —— 模型收到孤立 tool 消息会直接 400。
 * - 装进预算的部分保留原生消息（tool 结果按 maxToolChars 首尾截断）。
 * - 剩下的更早消息压成 summary，预算不超过总量的 25%。
 * - 一条都装不下时（最近的单轮就超预算），仍然返回这一轮，但把其中的 tool 结果
 *   截到预算的四分之一，并给出 summary 为空 —— 宁可截断，也不返回空历史。
 */
export function packHistory(
  history: ChatMessageLike[],
  budgetTokens: number,
  maxToolChars = 8000,
): PackedHistory {
  const all = Array.isArray(history) ? history : [];
  if (!all.length) {
    return { summary: '', recent: [], tokens: 0, collapsed: 0, compacted: false };
  }
  const budget = Math.max(512, Math.floor(budgetTokens || 0));
  const summaryBudget = Math.min(Math.floor(budget * 0.25), 3000);

  // 从尾部往前按 user 轮成组
  const groups: ChatMessageLike[][] = [];
  let current: ChatMessageLike[] = [];
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const message = all[i];
    current.unshift(message);
    if (message.role === 'user') {
      groups.unshift(current);
      current = [];
    }
  }
  // 开头没有 user 的残段（正常不会出现）并入最早的组，避免被丢掉
  if (current.length) {
    if (groups.length) groups[0] = [...current, ...groups[0]];
    else groups.push(current);
  }

  const totalTokens = estimateMessagesTokens(all);
  if (totalTokens <= budget) {
    return {
      summary: '',
      recent: all.map((message) => (message.role === 'tool'
        ? { ...message, content: trimToolContent(message.content, maxToolChars) }
        : message)),
      tokens: totalTokens,
      collapsed: 0,
      compacted: false,
    };
  }

  const recentBudgets = budget - summaryBudget;
  // 最近一轮自己就超预算：已经没有更早的历史可压，只能把这一轮里的工具结果 squeeze 一遍。
  // 否则这条超大结果会被原样送上去，请求直接 400 —— 那比少看到几行输出糟得多。
  // 判断必须放在循环之前：循环至少会留下最近一组，写进循环后面就等于永远不执行。
  const lastGroup = groups[groups.length - 1];
  if (estimateMessagesTokens(lastGroup) > budget) {
    const perTool = Math.max(400, Math.floor(budget / 4));
    const squeezed = lastGroup.map((message) => (message.role === 'tool'
      ? { ...message, content: trimToolContent(message.content, perTool) }
      : message));
    return {
      summary: '',
      recent: squeezed,
      tokens: estimateMessagesTokens(squeezed),
      collapsed: 0,
      compacted: true,
    };
  }

  const kept: ChatMessageLike[][] = [];
  let used = 0;
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    const groupTokens = estimateMessagesTokens(groups[i]);
    if (kept.length && used + groupTokens > recentBudgets) break;
    kept.unshift(groups[i]);
    used += groupTokens;
  }

  const keptCount = kept.reduce((sum, group) => sum + group.length, 0);
  const recent = kept.flat().map((message) => (message.role === 'tool'
    ? { ...message, content: trimToolContent(message.content, maxToolChars) }
    : message));
  const older = all.slice(0, all.length - keptCount);
  const summary = older.length ? renderHistorySummary(older, summaryBudget) : '';
  const tokens = estimateMessagesTokens(recent) + estimateTokens(summary);
  return { summary, recent, tokens, collapsed: older.length, compacted: older.length > 0 };
}

/** 给前端的一句话：12.3k / 128k */
export function formatTokenCount(value: number): string {
  const n = Math.max(0, Math.floor(value || 0));
  if (n < 1000) return `${n}`;
  if (n < 1_000_000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}
