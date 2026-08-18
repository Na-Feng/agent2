/**
 * Query Router 意图路由层核心数据类型与契约定义。
 *
 * 六类规范意图：
 *   - knowledge: 企业内部知识库问题（制度、流程、产品、手册、排障）→ 触发 RAG 检索
 *   - chat: 纯闲聊、无内部事实依赖的通用写作、数学、问候 → 通用模型直答
 *   - web: 今日天气、最新新闻、实时股价等外部时效数据 → Web/实时工具
 *   - tool: 业务动作与结构化 API 执行（查订单、提交审批等）→ 业务工具路由
 *   - hybrid: 混合任务（如“结合出差制度判断该票据能否报销并提交审批”）→ RAG + Tool/Web
 *   - ambiguous: 意图不明确、多轮指代残缺或低置信度 → 上下文补全 + 检索兜底/澄清
 */

import type { ChatMessage } from '../llm/types';

export type RouteIntent = 'knowledge' | 'chat' | 'web' | 'tool' | 'hybrid' | 'ambiguous';

/** 旧版五类意图定义（用于向后兼容） */
export type LegacyIntent = 'kb' | 'general' | 'followup' | 'realtime' | 'unknown';

export interface QueryRouteDecision {
  /** 规范化意图 */
  intent: RouteIntent;
  /** 置信度 (0 ~ 1) */
  confidence: number;
  /** 是否需要进入知识库检索 */
  requiresRetrieval: boolean;
  /** 是否需要外部 Web/时效信息 */
  requiresWeb: boolean;
  /** 是否需要执行业务工具 */
  requiresTool: boolean;
  /** 指代消解后的独立检索语句（若无需改写或无多轮，为原问题） */
  rewrittenQuery?: string | null;
  /** 决策来源追踪（用于审计与监控） */
  source?: 'rule' | 'cache' | 'llm' | 'guard' | 'fallback';
  /** 决策理由或规则标识（用于调试） */
  reason?: string | null;
  /** 触发降级保护标记 */
  fallback?: boolean;
}

export interface RouterContext {
  /** 当前用户输入 */
  query: string;
  /** 对话历史消息 */
  history?: ChatMessage[];
  /** 可选的会话摘要 */
  summary?: string;
  /** 中断信号 */
  signal?: AbortSignal;
}

export interface IQueryRouter {
  /** 做出完整的结构化路由决策 */
  decide(
    query: string,
    history?: ChatMessage[],
    summaryOrSignal?: string | AbortSignal,
    signal?: AbortSignal,
  ): Promise<QueryRouteDecision>;
  /** 快速分类意图 */
  classify(query: string, history?: ChatMessage[], signal?: AbortSignal): Promise<RouteIntent>;
}

/** 意图映射：新六类意图 ↔ 旧五类意图 */
export function toLegacyIntent(intent: RouteIntent): LegacyIntent {
  switch (intent) {
    case 'knowledge':
      return 'kb';
    case 'chat':
      return 'general';
    case 'web':
      return 'realtime';
    case 'tool':
      return 'unknown';
    case 'hybrid':
      return 'kb';
    case 'ambiguous':
    default:
      return 'unknown';
  }
}

export function fromLegacyIntent(legacy: LegacyIntent): RouteIntent {
  switch (legacy) {
    case 'kb':
      return 'knowledge';
    case 'general':
      return 'chat';
    case 'realtime':
      return 'web';
    case 'followup':
      return 'knowledge';
    case 'unknown':
    default:
      return 'ambiguous';
  }
}
