/**
 * 意图与检索 Query Router：判断用户问题意图，并在需要时消解多轮指代。
 *
 * Router 只负责优化路径，不是最终的事实裁判。调用失败时由调用方保守进入知识库链路。
 * 输出 intent 五类：kb / general / followup / realtime / unknown。
 */

import type { ChatProvider } from './provider';
import type { ChatMessage } from './types';
import { hasRealtimeSignal, hasStrongKnowledgeSignal } from './intent-signals';

export type Intent = 'kb' | 'general' | 'followup' | 'realtime' | 'unknown';

export interface RouterDecision {
  intent: Intent;
  /** 消解指代后的检索 Query；general/realtime 也会回传原问题，方便审计 */
  query: string;
  /** 模型自报置信度，仅用于高门槛的通用问题短路，不视为校准概率 */
  confidence?: number;
  /** Router 超时/解析失败时的保守降级标记 */
  fallback?: boolean;
}

export interface Router {
  /** 判断用户问题意图（可带历史上下文） */
  classify(question: string, history?: ChatMessage[], signal?: AbortSignal): Promise<Intent>;
  /** 一次调用同时完成意图判断与 Query 改写 */
  decide?(question: string, history?: ChatMessage[], signal?: AbortSignal): Promise<RouterDecision>;
}

export interface RouterConfig {
  provider: ChatProvider;
  model: string;
  /** Router 最长等待时间；超时必须保守查库，默认 500ms */
  timeoutMs?: number;
}

const ROUTER_SYSTEM_PROMPT = `你是意图分类与检索改写器。输出 JSON：
{"intent":"kb"|"general"|"followup"|"realtime"|"unknown","query":"...","confidence":0}
- kb: 需要查企业知识库（公司制度、产品手册、售后政策、内部资料）
- general: 常识/闲聊/通用知识（数学、问候、通用编程）
- followup: 依赖对话历史的补充信息或省略表达；query 必须补齐上下文后成为独立检索语句
- realtime: 天气、新闻、股价、汇率等时效数据
- unknown: 无法确定，调用方会保守查库
- query：消解代词后的完整检索语句；若无需检索，填当前问题
- confidence：0 到 1 之间的数，只表示你对 intent 的判断把握

只输出合法 JSON，不要其他内容。`;

/** 规则修正：LLM 分类噪声大，用确定性领域信号修正边界情况。 */
export function refineIntent(intent: Intent, question: string, hasHistory: boolean): Intent {
  const q = question;
  // 知识库强信号（即使 LLM 判 general/realtime/unknown 也归 kb）
  // 补充信息强信号（短位置/确认，如"我在天津"/"是的"）
  const followupKeywords = /^(我在|我住|我家在|我是)[^\s，。]{1,15}$|^(是的|对|对的|好的|嗯|没错)$/;

  // 补充信息信号优先（有历史时"我在天津"是 followup，即使 LLM 判 kb）
  if (hasHistory && followupKeywords.test(q)) return 'followup';

  switch (intent) {
    case 'followup':
      // followup 但无历史 → 不是补充（可能是误判），降级 general
      if (!hasHistory) return 'general';
      return 'followup';
    case 'realtime':
      // realtime 但含知识库强信号（"公司考勤时间"）→ 归 kb
      if (hasStrongKnowledgeSignal(q)) return 'kb';
      if (hasRealtimeSignal(q)) return 'realtime';
      // realtime 但无实时信号 → 保守查库
      return 'kb';
    case 'kb':
      // kb 但含实时强信号且无知识库信号 → realtime
      if (hasRealtimeSignal(q) && !hasStrongKnowledgeSignal(q)) return 'realtime';
      return 'kb';
    case 'unknown':
      if (hasStrongKnowledgeSignal(q)) return 'kb';
      if (hasRealtimeSignal(q)) return 'realtime';
      return 'general';
    case 'general':
      // 通用判断也必须接受确定性的领域信号覆盖，避免内部问题被放行到闲聊。
      if (hasStrongKnowledgeSignal(q)) return 'kb';
      if (hasRealtimeSignal(q)) return 'realtime';
      return 'general';
    default:
      return intent;
  }
}

export function createRouter(config: RouterConfig): Router {
  const { provider, model } = config;
  const timeoutMs = config.timeoutMs ?? 500;

  async function decide(question: string, history?: ChatMessage[], parentSignal?: AbortSignal): Promise<RouterDecision> {
    try {
      let userContent = question;
      if (history?.length) {
        const lastFew = history.slice(-4);
        const historyText = lastFew
          .map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${(m.content ?? '').slice(0, 150)}`)
          .join('\n');
        userContent = `【对话历史】\n${historyText}\n\n【当前问题】\n${question}`;
      }

      const controller = new AbortController();
      const onParentAbort = () => controller.abort(parentSignal?.reason);
      if (parentSignal?.aborted) {
        onParentAbort();
      } else {
        parentSignal?.addEventListener('abort', onParentAbort, { once: true });
      }
      let result;
      try {
        result = await withTimeout(provider.chat({
          model,
          messages: [
            { role: 'system', content: ROUTER_SYSTEM_PROMPT },
            { role: 'user', content: userContent },
          ],
          maxTokens: 80,
          temperature: 0,
          signal: controller.signal,
        }), timeoutMs);
      } catch (err) {
        controller.abort();
        throw err;
      } finally {
        parentSignal?.removeEventListener('abort', onParentAbort);
      }
      const parsed = parseRouterJson(result.message.content ?? '');
      const rawIntent = normalizeIntent(parsed.intent);
      const refinedIntent = refineIntent(rawIntent, question, !!history?.length);
      // 模型明确返回 unknown 时保留不确定态；不能因“无关键词”自动把它升级成可绕过知识库的 general。
      const intent = rawIntent === 'unknown' && refinedIntent === 'general' ? 'unknown' : refinedIntent;
      const query = typeof parsed.query === 'string' && parsed.query.trim()
        ? parsed.query.trim().slice(0, 500)
        : question.trim();
      const confidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
        ? Math.max(0, Math.min(1, parsed.confidence))
        : undefined;
      return { intent, query, confidence };
    } catch (err) {
      // Router 失败：不允许直接走 general，交给调用方保守查库。
      console.warn(`[router] 决策失败，保守查库: ${(err as Error).message}`);
      return { intent: 'unknown', query: question.trim(), confidence: 0, fallback: true };
    }
  }

  async function classify(question: string, history?: ChatMessage[], signal?: AbortSignal): Promise<Intent> {
    const decision = await decide(question, history, signal);
    return decision.fallback ? 'kb' : decision.intent;
  }

  return { classify, decide };
}

function normalizeIntent(value: unknown): Intent {
  return value === 'kb' || value === 'general' || value === 'followup' || value === 'realtime' || value === 'unknown'
    ? value
    : 'unknown';
}

function parseRouterJson(content: string): { intent?: unknown; query?: unknown; confidence?: unknown } {
  const match = content.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('Router 输出不是 JSON');
  const parsed: unknown = JSON.parse(match[0]);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Router JSON 不是对象');
  }
  return parsed as { intent?: unknown; query?: unknown; confidence?: unknown };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Router 超时（${timeoutMs}ms）`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
