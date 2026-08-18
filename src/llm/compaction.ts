/**
 * 上下文压缩器（借鉴 deepseek-harness 的 compaction 设计）。
 *
 * 问题：长对话 / 多轮检索会把上下文撑爆（CONTEXT_WINDOW_EXCEEDED 直接失败）。
 * 方案：压力阈值触发 + 溢出恢复链。
 *
 *   - 压力触发：请求前估算 token，超过阈值（如 80% 窗口）→ 压缩早期对话
 *   - 压缩动作：把最早的一部分消息摘要成一条 summary（保留最近的对话）
 *   - 工具配对平衡：压缩边界不能拦腰截断 tool_call 和它的 tool_result
 *   - 溢出恢复：请求失败 CONTEXT_WINDOW_EXCEEDED → 强制压缩 → 重试
 *
 * 消息历史结构（我们 agent 的 messages）：
 *   [system, user, assistant(toolCalls), tool(result), ..., assistant(回答)]
 * 压缩时：把最早的 [user ... assistant] 段摘要，保留 system + 最近的对话。
 */

import type { ChatMessage } from './types';
import type { ChatProvider } from './provider';
import { estimateTokens } from '../search/tokens';

export interface CompactionConfig {
  /** 触发阈值（窗口比例），默认 0.8 */
  thresholdRatio?: number;
  /** 上下文窗口（token），默认 8000 */
  contextWindow?: number;
  /** 压缩后保留最近的 token，默认 2000 */
  retainTokens?: number;
  /** 摘要模型（缺省用主模型） */
  summarizeModel?: string;
  /** 压缩用 provider（缺省用主 provider） */
  provider?: ChatProvider;
}

export interface CompactionResult {
  /** 压缩后的消息（含 summary 替换） */
  messages: ChatMessage[];
  /** 是否发生了压缩 */
  compacted: boolean;
  /** 被压缩掉的消息数 */
  removedCount: number;
  /** 压缩摘要内容 */
  summary?: string;
}

/** 估算单条消息 token（中文约 1.5 字/token，英文约 4 字符/token；口径统一走 search/tokens） */
export function estimateMessageTokens(msg: ChatMessage): number {
  return estimateTokens(msg.content ?? '');
}

export function estimateMessagesTokens(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

/**
 * 找可压缩区间：从 system 之后开始，向前取到"工具调用配对平衡"的边界。
 * 返回可压缩的消息索引范围 [start, end)（不含 end）。
 * 规则：
 *   - 从索引 1（system 之后）开始
 *   - 逐条累积，直到配对平衡（无未配对的 tool_call）且保留尾部 retainTokens
 */
export function findCompressRange(
  messages: ChatMessage[],
  retainTokens: number,
): { start: number; end: number } | null {
  if (messages.length <= 3) return null; // system + user + 太少，不值得

  // 从后往前：保留尾部 retainTokens
  let tailTokens = 0;
  let tailStart = messages.length; // 保留的起始（默认全保留）
  for (let i = messages.length - 1; i >= 1; i--) {
    tailTokens += estimateMessageTokens(messages[i]);
    if (tailTokens >= retainTokens) {
      tailStart = i;
      break;
    }
  }

  // 可压缩区间 [1, tailStart)
  // 若 tailStart 没找到（消息总量 < retainTokens）→ 压缩整个除 system 外的部分
  const compressEnd = tailStart < messages.length ? tailStart : messages.length;
  if (compressEnd <= 1) return null; // 没有可压缩的

  // 配对平衡：从 compressEnd 往前退，直到 tool_call 和 tool_result 配对
  // 区间内不能有"孤立的 tool_result"（它的 tool_call 被压缩掉了）
  let end = compressEnd;
  for (let i = end - 1; i >= 1; i--) {
    const msg = messages[i];
    if (msg.role === 'tool' && msg.toolCallId) {
      // 检查它的 tool_call 是否在区间内（或恰好在边界被保留）
      const callIdx = findToolCallIndex(messages, msg.toolCallId, i);
      if (callIdx < 1) {
        // tool_call 在区间外（system 之前或不存在）→ 这个 tool 结果不能压缩，边界前移
        end = i;
        break;
      }
    }
  }

  if (end <= 1) return null;
  return { start: 1, end };
}

/** 找 tool_call 消息的索引（按 toolCallId 匹配 assistant.toolCalls） */
function findToolCallIndex(messages: ChatMessage[], callId: string, beforeIdx: number): number {
  for (let i = beforeIdx - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'assistant' && msg.toolCalls?.some((tc) => tc.id === callId)) {
      return i;
    }
  }
  return -1;
}

/** 生成压缩摘要 prompt */
const SUMMARIZE_PROMPT = (content: string) =>
  `请把下面这段对话历史压缩成一份简洁的摘要，保留关键信息（用户意图、已确认的事实、工具调用的结论），用于后续继续对话。用中文，100 字以内。

对话历史：
${content}`;

export interface CompactionEngine {
  /** 配置的上下文窗口（token），供外部展示用量 */
  readonly windowTokens: number;
  /** 当前用量估算（token） */
  estimateUsage(messages: ChatMessage[]): number;
  /** 检查是否需要压缩，需要则压缩 */
  maybeCompress(messages: ChatMessage[], signal?: AbortSignal): Promise<CompactionResult>;
  /** 强制压缩（溢出恢复用） */
  forceCompress(messages: ChatMessage[], signal?: AbortSignal): Promise<CompactionResult>;
  /** 检查窗口状态：ok（正常）/ compress（需压缩）/ reject（超限拒绝） */
  checkWindow(messages: ChatMessage[]): { status: 'ok' | 'compress' | 'reject'; usedTokens: number };
}

export function createCompactionEngine(config: CompactionConfig = {}): CompactionEngine {
  const {
    thresholdRatio = 0.8,
    contextWindow = 8000,
    retainTokens = 2000,
    provider,
    summarizeModel,
  } = config;

  const threshold = Math.floor(contextWindow * thresholdRatio);
  // 窗口保护：超过 95% 拒绝继续（防止真的溢出）
  const rejectRatio = 0.95;
  const rejectThreshold = Math.floor(contextWindow * rejectRatio);

  /** 检查窗口状态 */
  function checkWindow(messages: ChatMessage[]): { status: 'ok' | 'compress' | 'reject'; usedTokens: number } {
    const used = estimateMessagesTokens(messages);
    if (used > rejectThreshold) return { status: 'reject', usedTokens: used };
    if (used > threshold) return { status: 'compress', usedTokens: used };
    return { status: 'ok', usedTokens: used };
  }

  async function summarize(msgs: ChatMessage[], signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('上下文压缩已取消');
    }
    if (!provider) {
      // 无 provider：用简单截断代替（不理想但可用）
      const text = msgs.map((m) => `${m.role}: ${m.content ?? ''}`).join('\n');
      return `[摘要] ${text.slice(0, 300)}`;
    }
    const content = msgs.map((m) => `${m.role}: ${m.content ?? ''}`).join('\n').slice(0, 3000);
    const result = await provider.chat({
      model: summarizeModel ?? 'default',
      messages: [
        { role: 'system', content: '你是对话摘要器。' },
        { role: 'user', content: SUMMARIZE_PROMPT(content) },
      ],
      maxTokens: 200,
      signal,
    });
    return result.message.content ?? '[摘要失败]';
  }

  async function compress(messages: ChatMessage[], signal?: AbortSignal): Promise<CompactionResult> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('上下文压缩已取消');
    }
    const range = findCompressRange(messages, retainTokens);
    if (!range) {
      return { messages, compacted: false, removedCount: 0 };
    }
    const toCompress = messages.slice(range.start, range.end);
    const summary = await summarize(toCompress, signal);
    // 重组：system + [summary user] + 尾部保留
    const kept = [messages[0], { role: 'user' as const, content: `[对话摘要] ${summary}` }, ...messages.slice(range.end)];
    return {
      messages: kept,
      compacted: true,
      removedCount: range.end - range.start,
      summary,
    };
  }

  async function maybeCompress(messages: ChatMessage[], signal?: AbortSignal): Promise<CompactionResult> {
    const total = estimateMessagesTokens(messages);
    if (total > threshold) {
      return compress(messages, signal);
    }
    return { messages, compacted: false, removedCount: 0 };
  }

  return {
    windowTokens: contextWindow,
    estimateUsage: estimateMessagesTokens,
    maybeCompress,
    forceCompress: compress,
    checkWindow,
  };
}
