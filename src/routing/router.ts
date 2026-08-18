/**
 * 统一分层路由器（Unified Router Facade）
 *
 * 调度流水线：
 *   User Query + Context
 *       ↓
 *   Tier 0: Route Cache (0ms 缓存命中)
 *       ↓ (未命中)
 *   Tier 1: Rule Router (<1ms 规则短路明显闲聊/明显知识/明显实时/明显动作)
 *       ↓ (未命中或不确定)
 *   Tier 2: Small LLM Router (六分类 + 指代改写二合一，带超时熔断)
 *       ↓
 *   Tier 3: Route Guard (服务端防幻觉守卫 + 置信度分层校验 + 冲突修正)
 *       ↓
 *   写入 Route Cache → 返回 Final QueryRouteDecision
 */

import type { ChatProvider } from '../llm/provider';
import type { ChatMessage } from '../llm/types';
import type { IQueryRouter, QueryRouteDecision, RouteIntent } from './types';
import { RuleRouter } from './rule-router';
import { SmallLLMRouter, type LLMRouterConfig } from './llm-router';
import { RouteGuard } from './route-guard';
import { RouteCache, type RouteCacheConfig } from './route-cache';

export interface UnifiedRouterConfig {
  provider: ChatProvider;
  model: string;
  timeoutMs?: number;
  maxTokens?: number;
  cache?: RouteCacheConfig | boolean;
}

export class UnifiedRouter implements IQueryRouter {
  private ruleRouter: RuleRouter;
  private llmRouter: SmallLLMRouter;
  private routeGuard: RouteGuard;
  private cache: RouteCache | null;

  constructor(config: UnifiedRouterConfig) {
    this.ruleRouter = new RuleRouter();
    this.llmRouter = new SmallLLMRouter({
      provider: config.provider,
      model: config.model,
      timeoutMs: config.timeoutMs,
      maxTokens: config.maxTokens,
    });
    this.routeGuard = new RouteGuard();
    this.cache = config.cache === false
      ? null
      : new RouteCache(typeof config.cache === 'object' ? config.cache : {});
  }

  async decide(
    query: string,
    history?: ChatMessage[],
    summaryOrSignal?: string | AbortSignal,
    maybeSignal?: AbortSignal,
  ): Promise<QueryRouteDecision> {
    const rawQuery = query.trim();
    const hasHistory = Boolean(history?.length);
    const summary = typeof summaryOrSignal === 'string' ? summaryOrSignal : undefined;
    const signal = summaryOrSignal instanceof AbortSignal ? summaryOrSignal : maybeSignal;

    // Tier 0: 检查缓存
    if (this.cache) {
      const cached = this.cache.get(rawQuery, history, summary);
      if (cached) return cached;
    }

    // Tier 1: 规则短路路由器
    const ruleDecision = this.ruleRouter.route(rawQuery, hasHistory);
    if (ruleDecision) {
      const guardedRule = this.routeGuard.guard(ruleDecision, rawQuery, hasHistory);
      if (this.cache) this.cache.set(rawQuery, guardedRule, history, summary);
      return guardedRule;
    }

    // Tier 2: 小模型意图识别与 Query 改写
    const llmDecision = await this.llmRouter.route(rawQuery, history, summary, signal);

    // Tier 3: 服务端防幻觉守卫与置信度裁决
    const finalDecision = this.routeGuard.guard(llmDecision, rawQuery, hasHistory);

    // 写入缓存
    if (this.cache && !finalDecision.fallback) {
      this.cache.set(rawQuery, finalDecision, history, summary);
    }

    return finalDecision;
  }

  async classify(query: string, history?: ChatMessage[], signal?: AbortSignal): Promise<RouteIntent> {
    const decision = await this.decide(query, history, undefined, signal);
    return decision.intent;
  }

  getCacheStats() {
    return this.cache ? this.cache.getStats() : { size: 0, hits: 0, misses: 0, hitRate: 0 };
  }

  clearCache() {
    this.cache?.clear();
  }
}

export function createUnifiedRouter(config: UnifiedRouterConfig): UnifiedRouter {
  return new UnifiedRouter(config);
}
