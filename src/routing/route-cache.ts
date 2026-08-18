/**
 * Tier 0: 路由缓存管理器（Route Cache）
 *
 * 目标：对相同 Query + 上下文的路由决策进行毫秒级复用，降低小模型重复调用开销。
 *
 * 特性：
 *   1. 内存 LRU + TTL（默认 1 小时，容量上限 1000）
 *   2. 上下文感知 Key（单轮与多轮独立生成 Cache Key）
 *   3. 命中统计与可观测性
 */

import { createHash } from 'node:crypto';
import type { ChatMessage } from '../llm/types';
import type { QueryRouteDecision } from './types';

export interface RouteCacheConfig {
  /** 缓存条目上限，默认 1000 */
  maxEntries?: number;
  /** 缓存过期时间（毫秒），默认 1 小时 */
  ttlMs?: number;
}

interface CacheItem {
  decision: QueryRouteDecision;
  expiresAt: number;
}

export class RouteCache {
  private cache = new Map<string, CacheItem>();
  private maxEntries: number;
  private ttlMs: number;
  private hits = 0;
  private misses = 0;

  constructor(config: RouteCacheConfig = {}) {
    this.maxEntries = config.maxEntries ?? 1000;
    this.ttlMs = config.ttlMs ?? 3600 * 1000; // 1h
  }

  get(query: string, history?: ChatMessage[], summary?: string): QueryRouteDecision | null {
    const key = this.generateKey(query, history, summary);
    const item = this.cache.get(key);

    if (!item) {
      this.misses++;
      return null;
    }

    if (Date.now() > item.expiresAt) {
      this.cache.delete(key);
      this.misses++;
      return null;
    }

    // LRU: 刷新到最新位置
    this.cache.delete(key);
    this.cache.set(key, item);
    this.hits++;

    return {
      ...item.decision,
      source: 'cache',
    };
  }

  set(query: string, decision: QueryRouteDecision, history?: ChatMessage[], summary?: string): void {
    // 失败降级的结果不缓存
    if (decision.fallback) return;

    const key = this.generateKey(query, history, summary);
    if (this.cache.size >= this.maxEntries) {
      // 淘汰最老的一条
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }

    this.cache.set(key, {
      decision: { ...decision },
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  clear(): void {
    this.cache.clear();
    this.hits = 0;
    this.misses = 0;
  }

  getStats(): { size: number; hits: number; misses: number; hitRate: number } {
    const total = this.hits + this.misses;
    return {
      size: this.cache.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Number((this.hits / total).toFixed(4)) : 0,
    };
  }

  private generateKey(query: string, history?: ChatMessage[], summary?: string): string {
    const q = query.trim().toLowerCase();
    if (!history?.length && !summary) {
      return `single:${q}`;
    }

    const lastFew = history?.slice(-3) ?? [];
    const histStr = lastFew.map((m) => `${m.role}:${m.content ?? ''}`).join('|');
    const hash = createHash('md5').update(`${histStr}#${summary ?? ''}`).digest('hex').slice(0, 12);
    return `multi:${hash}:${q}`;
  }
}
