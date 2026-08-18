/**
 * 意图与检索 Query Router（向后兼容适配层与统一导出）。
 *
 * 底层已全面升级至 src/routing 分层架构：
 *   Tier 0: 路由缓存 (Route Cache)
 *   Tier 1: 规则路由 (Rule Router, <1ms 短路)
 *   Tier 2: 小模型路由 (Small LLM Router, 六分类 + 改写)
 *   Tier 3: 路由守卫 (Route Guard, 防幻觉拦截)
 */

import type { ChatProvider } from './provider';
import type { ChatMessage } from './types';
import {
  createUnifiedRouter,
  toLegacyIntent,
  type RouteIntent,
  type QueryRouteDecision,
  type LegacyIntent,
  type UnifiedRouterConfig,
} from '../routing';
import { RouteGuard } from '../routing/route-guard';

export * from '../routing';

export type Intent = LegacyIntent;

export interface RouterDecision {
  intent: Intent;
  /** 消解指代后的检索 Query；general/realtime 也会回传原问题，方便审计 */
  query: string;
  /** 模型自报置信度 */
  confidence?: number;
  /** Router 超时/解析失败时的保守降级标记 */
  fallback?: boolean;
  /** 扩展原生决策对象（供新版 Agent 使用） */
  rawDecision?: QueryRouteDecision;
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
  /** 是否启用缓存，默认 true */
  cache?: boolean;
}

/** 规则修正兼容函数（保留给单测直接调用） */
export function refineIntent(intent: Intent, question: string, hasHistory: boolean): Intent {
  const guard = new RouteGuard();
  const rawIntent: RouteIntent =
    intent === 'kb' ? 'knowledge'
    : intent === 'general' ? 'chat'
    : intent === 'realtime' ? 'web'
    : intent === 'followup' ? 'knowledge'
    : 'ambiguous';

  const mockDecision: QueryRouteDecision = {
    intent: rawIntent,
    confidence: 0.8,
    requiresRetrieval: rawIntent === 'knowledge',
    requiresWeb: rawIntent === 'web',
    requiresTool: false,
    rewrittenQuery: question,
  };

  const guarded = guard.guard(mockDecision, question, hasHistory);
  return toLegacyIntent(guarded.intent);
}

/** 创建标准兼容路由器实例 */
export function createRouter(config: RouterConfig): Router {
  const unified = createUnifiedRouter({
    provider: config.provider,
    model: config.model,
    timeoutMs: config.timeoutMs,
    cache: config.cache ?? true,
  });

  async function decide(
    question: string,
    history?: ChatMessage[],
    signal?: AbortSignal,
  ): Promise<RouterDecision> {
    const d = await unified.decide(question, history, undefined, signal);
    const legacyIntent = d.fallback ? 'unknown' : toLegacyIntent(d.intent);
    return {
      intent: legacyIntent,
      query: d.rewrittenQuery ?? question.trim(),
      confidence: d.confidence,
      fallback: d.fallback,
      rawDecision: d,
    };
  }

  async function classify(
    question: string,
    history?: ChatMessage[],
    signal?: AbortSignal,
  ): Promise<Intent> {
    const decision = await decide(question, history, signal);
    return decision.fallback ? 'kb' : decision.intent;
  }

  return { classify, decide };
}
