/**
 * Router 评测指标与评估计算器。
 *
 * 核心指标：
 *   1. Route Accuracy: 整体意图路由准确率
 *   2. False Chat Rate (最高优先级!): 本应查库或工具的问题却被误判为 Chat 放行自由生成的比例
 *   3. False Knowledge Rate: 本应 Chat 的问题却被强制走 RAG 检索的比例
 *   4. Latency (Avg, P95): 路由决策耗时
 *   5. Cache Hit Rate: 缓存命中率
 */

import type { RouteIntent, QueryRouteDecision } from '../src/routing/types';
import type { ChatMessage } from '../src/llm/types';

export interface RouterEvalItem {
  id: string;
  query: string;
  expected: RouteIntent;
  history?: ChatMessage[];
  expectedRewriteKeywords?: string[];
  description?: string;
}

export interface RouterEvalMetrics {
  total: number;
  accuracy: number;
  falseChatRate: number;
  falseKnowledgeRate: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  details: {
    id: string;
    query: string;
    expected: RouteIntent;
    actual: RouteIntent;
    passed: boolean;
    confidence: number;
    source?: string;
    latencyMs: number;
    rewrittenQuery?: string | null;
  }[];
}

export async function evaluateRouter(
  dataset: RouterEvalItem[],
  router: { decide: (q: string, h?: ChatMessage[]) => Promise<QueryRouteDecision> },
): Promise<RouterEvalMetrics> {
  const details: RouterEvalMetrics['details'] = [];
  const latencies: number[] = [];

  let correctCount = 0;
  let falseChatCount = 0;
  let shouldNotBeChatCount = 0;
  let falseKnowledgeCount = 0;
  let shouldBeChatCount = 0;

  for (const item of dataset) {
    const start = Date.now();
    const decision = await router.decide(item.query, item.history);
    const latency = Date.now() - start;
    latencies.push(latency);

    const actual = decision.intent;
    const passed = (actual === item.expected) || (item.expected === 'knowledge' && actual === 'hybrid');

    if (passed) {
      correctCount++;
    }

    // 统计 False Chat Rate (应是 knowledge/tool/hybrid 却判为 chat)
    if (item.expected === 'knowledge' || item.expected === 'tool' || item.expected === 'hybrid') {
      shouldNotBeChatCount++;
      if (actual === 'chat') {
        falseChatCount++;
      }
    }

    // 统计 False Knowledge Rate (应是 chat 却判为 knowledge)
    if (item.expected === 'chat') {
      shouldBeChatCount++;
      if (actual === 'knowledge') {
        falseKnowledgeCount++;
      }
    }

    details.push({
      id: item.id,
      query: item.query,
      expected: item.expected,
      actual,
      passed,
      confidence: decision.confidence,
      source: decision.source,
      latencyMs: latency,
      rewrittenQuery: decision.rewrittenQuery,
    });
  }

  latencies.sort((a, b) => a - b);
  const avgLatency = Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length);
  const p95Latency = latencies[Math.floor(latencies.length * 0.95)] ?? 0;

  return {
    total: dataset.length,
    accuracy: Number((correctCount / dataset.length).toFixed(4)),
    falseChatRate: shouldNotBeChatCount > 0 ? Number((falseChatCount / shouldNotBeChatCount).toFixed(4)) : 0,
    falseKnowledgeRate: shouldBeChatCount > 0 ? Number((falseKnowledgeCount / shouldBeChatCount).toFixed(4)) : 0,
    avgLatencyMs: avgLatency,
    p95LatencyMs: p95Latency,
    details,
  };
}
