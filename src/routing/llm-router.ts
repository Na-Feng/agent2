/**
 * Tier 2: 小模型路由器（Small LLM Router）
 *
 * 职责：
 *   1. 意图六分类 + 多轮指代消解二合一（单次 LLM 推理完成）
 *   2. 输入仅传入会话摘要 + 最近 2~4 轮对话，控制 Token 与延迟
 *   3. 强制要求结构化 JSON 输出，并进行服务端 Schema 校验
 *   4. 超时/异常时自动触发安全降级（保守查库），严禁抛错中断服务
 */

import type { ChatProvider } from '../llm/provider';
import type { ChatMessage } from '../llm/types';
import type { QueryRouteDecision, RouteIntent } from './types';

export interface LLMRouterConfig {
  provider: ChatProvider;
  model: string;
  /** Router 最长等待时间（毫秒），超时进入保守查库，默认 500ms */
  timeoutMs?: number;
  /** 最大输出 Token 数，默认 90 */
  maxTokens?: number;
}

const ROUTER_SYSTEM_PROMPT = `你是智能问答路由与改写器。请根据历史上下文和当前提问，输出紧凑 JSON：
{
  "intent": "knowledge"|"chat"|"web"|"tool"|"hybrid"|"ambiguous",
  "confidence": 0.95,
  "requiresRetrieval": true,
  "requiresWeb": false,
  "requiresTool": false,
  "rewrittenQuery": "消解代词后的完整独立检索语句",
  "reason": "简要分类原因"
}

分类定义：
- knowledge: 内部制度、流程、产品手册、售后、公司资料（追问必须消解代词补全主体，如将"那试用期呢"改写为"公司年假制度中试用期员工规定"）
- chat: 纯闲聊、通用编程、数学、翻译、头脑风暴（无需内部资料）
- web: 天气、当日新闻、实时汇率、股价等外部时效信息
- tool: 业务操作（如查订单状态、提交审批、创建任务等）
- hybrid: 同时依赖内部知识与工具/外部数据（如"根据差旅制度核算这张票能否报销"）
- ambiguous: 上下文严重缺失或意图完全不明确

只输出合法 JSON，禁止包含任何 markdown 解释或额外文本。`;

export class SmallLLMRouter {
  private provider: ChatProvider;
  private model: string;
  private timeoutMs: number;
  private maxTokens: number;

  constructor(config: LLMRouterConfig) {
    this.provider = config.provider;
    this.model = config.model;
    this.timeoutMs = config.timeoutMs ?? 500;
    this.maxTokens = config.maxTokens ?? 90;
  }

  async route(
    query: string,
    history?: ChatMessage[],
    summary?: string,
    parentSignal?: AbortSignal,
  ): Promise<QueryRouteDecision> {
    const rawQuery = query.trim();
    const userContent = this.buildPromptContent(rawQuery, history, summary);

    const controller = new AbortController();
    const onParentAbort = () => controller.abort(parentSignal?.reason);
    if (parentSignal?.aborted) {
      onParentAbort();
    } else {
      parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const result = await withTimeout(
        this.provider.chat({
          model: this.model,
          messages: [
            { role: 'system', content: ROUTER_SYSTEM_PROMPT },
            { role: 'user', content: userContent },
          ],
          maxTokens: this.maxTokens,
          temperature: 0,
          signal: controller.signal,
        }),
        this.timeoutMs,
      );

      const parsed = parseRouterJson(result.message.content ?? '');
      return normalizeDecision(parsed, rawQuery);
    } catch (err) {
      controller.abort();
      console.warn(`[SmallLLMRouter] 决策异常或超时，执行安全降级: ${(err as Error).message}`);
      return createSafeFallbackDecision(rawQuery, `fallback_error: ${(err as Error).message}`);
    } finally {
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  }

  private buildPromptContent(query: string, history?: ChatMessage[], summary?: string): string {
    const parts: string[] = [];
    if (summary) {
      parts.push(`【会话摘要】\n${summary}`);
    }
    if (history?.length) {
      const recent = history.slice(-4);
      const historyText = recent
        .map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${(m.content ?? '').slice(0, 150)}`)
        .join('\n');
      parts.push(`【最近对话】\n${historyText}`);
    }
    parts.push(`【当前问题】\n${query}`);
    return parts.join('\n\n');
  }
}

/** 解析并规范化模型返回的 JSON */
function parseRouterJson(content: string): Record<string, unknown> {
  const clean = content.trim().replace(/```(?:json)?/gi, '');
  const match = clean.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('模型输出非有效 JSON 对象');
  const parsed = JSON.parse(match[0]);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('模型 JSON 顶层不是对象');
  }
  return parsed as Record<string, unknown>;
}

function normalizeDecision(parsed: Record<string, unknown>, rawQuery: string): QueryRouteDecision {
  const intentStr = String(parsed.intent ?? '').toLowerCase().trim();
  // 兼容旧版 intent 值 (kb -> knowledge, general -> chat, realtime -> web)
  const mappedIntent =
    intentStr === 'kb' ? 'knowledge'
    : intentStr === 'general' ? 'chat'
    : intentStr === 'realtime' ? 'web'
    : intentStr;

  const intent = isValidIntent(mappedIntent) ? mappedIntent : 'ambiguous';

  let confidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
    ? Math.max(0, Math.min(1, parsed.confidence))
    : 0.7;

  // 补全布尔标记
  const requiresRetrieval = typeof parsed.requiresRetrieval === 'boolean'
    ? parsed.requiresRetrieval
    : (intent === 'knowledge' || intent === 'hybrid');

  const requiresWeb = typeof parsed.requiresWeb === 'boolean'
    ? parsed.requiresWeb
    : (intent === 'web' || intent === 'hybrid');

  const requiresTool = typeof parsed.requiresTool === 'boolean'
    ? parsed.requiresTool
    : (intent === 'tool' || intent === 'hybrid');

  // 兼容 rewrittenQuery 与 query 字段
  const rawRewritten = typeof parsed.rewrittenQuery === 'string' ? parsed.rewrittenQuery : parsed.query;
  const rewrittenQuery = typeof rawRewritten === 'string' && rawRewritten.trim()
    ? rawRewritten.trim().slice(0, 500)
    : rawQuery;

  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : null;

  return {
    intent,
    confidence,
    requiresRetrieval,
    requiresWeb,
    requiresTool,
    rewrittenQuery,
    source: 'llm',
    reason,
  };
}

function isValidIntent(value: string): value is RouteIntent {
  return ['knowledge', 'chat', 'web', 'tool', 'hybrid', 'ambiguous'].includes(value);
}

/** 生成保守降级结果 */
export function createSafeFallbackDecision(query: string, reason = 'fallback_conservative'): QueryRouteDecision {
  return {
    intent: 'ambiguous',
    confidence: 0,
    requiresRetrieval: true,
    requiresWeb: false,
    requiresTool: false,
    rewrittenQuery: query,
    source: 'fallback',
    reason,
    fallback: true,
  };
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
