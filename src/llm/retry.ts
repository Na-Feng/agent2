/**
 * Durable retry：可重启安全的重试。
 *
 * 借鉴 deepseek-harness 的 llm-retry 设计：
 *   - 策略按错误码白名单（AUTH/QUOTA/INVALID/CONTEXT 不重试；RATE_LIMIT/SERVER/NETWORK 重试）
 *   - 指数退避 + 抖动 + 尊重 Retry-After
 *   - 重试事件写日志，计数从日志折叠恢复 —— 重启后重试计数不归零，避免无限重试
 *
 * 用法：
 *   const policy = { maxRetries: 3, retryableCodes: ['RATE_LIMIT','SERVER','NETWORK'] };
 *   const result = await withRetry(async () => provider.chat(...), {
 *     policy,
 *     logRetry: (event) => retryLog.append(event),  // durable 日志
 *   });
 */

import fs from 'node:fs';
import path from 'node:path';
import type { LlmErrorCode } from './errors';

export interface RetryPolicy {
  /** 最大重试次数 */
  maxRetries: number;
  /** 可重试的错误码白名单 */
  retryableCodes: LlmErrorCode[];
  /** 初始退避 ms */
  initialDelayMs?: number; // 默认 500
  /** 最大退避 ms */
  maxDelayMs?: number; // 默认 8000
  /** 抖动比例 */
  jitterRatio?: number; // 默认 0.3
}

export interface RetryEvent {
  /** 请求唯一 ID（同一请求重试共享） */
  requestId: string;
  /** 重试序号（第几次重试，0 开始） */
  attempt: number;
  /** 触发重试的错误码 */
  code: LlmErrorCode;
  /** 触发重试的错误消息 */
  message: string;
  timestamp: string;
}

/** 重试日志接口：可写可读（durable） */
export interface RetryLog {
  /** 追加一条重试事件 */
  append(event: RetryEvent): Promise<void> | void;
  /** 读取某个 requestId 的重试计数（从日志折叠） */
  count(requestId: string): number;
}

/** 内存重试日志（简单版；生产可换文件/DB 实现） */
export class InMemoryRetryLog implements RetryLog {
  private events: RetryEvent[] = [];
  append(event: RetryEvent): void {
    this.events.push(event);
  }
  count(requestId: string): number {
    return this.events.filter((e) => e.requestId === requestId).length;
  }
  all(): RetryEvent[] {
    return [...this.events];
  }
}

/** 文件重试日志（durable，重启安全） */
export class FileRetryLog implements RetryLog {
  private events: RetryEvent[] = [];
  constructor(private filePath: string) {
    try {
      // 同步读（构造时）
      const fsMod = fs;
      if (fsMod.existsSync(filePath)) {
        this.events = JSON.parse(fsMod.readFileSync(filePath, 'utf-8')) as RetryEvent[];
      }
    } catch {
      this.events = [];
    }
  }
  append(event: RetryEvent): void {
    this.events.push(event);
    try {
      const fsMod = fs;
      const pathMod = path;
      fsMod.mkdirSync(pathMod.dirname(this.filePath), { recursive: true });
      fsMod.writeFileSync(this.filePath, JSON.stringify(this.events, null, 2));
    } catch {
      /* 写失败忽略（内存仍有效） */
    }
  }
  count(requestId: string): number {
    return this.events.filter((e) => e.requestId === requestId).length;
  }
  all(): RetryEvent[] {
    return [...this.events];
  }
}

export interface WithRetryOptions<T> {
  policy: RetryPolicy;
  retryLog: RetryLog;
  /** 执行请求（需返回可重试的结果） */
  operation: () => Promise<T>;
  /** 从结果提取错误（成功返回 null） */
  extractError: (result: T) => { code: LlmErrorCode; message: string; retryAfterMs?: number | null } | null;
  /** 请求 ID 生成器（默认随机） */
  requestId?: string;
  /** 进度回调（测试用） */
  onRetry?: (event: RetryEvent) => void;
}

/** 指数退避 + 抖动 + Retry-After */
function backoffDelay(policy: RetryPolicy, attempt: number, retryAfterMs?: number | null): number {
  if (retryAfterMs) return retryAfterMs;
  const base = Math.min(policy.initialDelayMs ?? 500, policy.maxDelayMs ?? 8000);
  const delay = Math.min(base * 2 ** attempt, policy.maxDelayMs ?? 8000);
  const jitter = delay * (policy.jitterRatio ?? 0.3) * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(delay + jitter));
}

/**
 * 带 durable 重试的执行器。
 * 重试计数从日志折叠（重启后仍准确），超过 maxRetries 抛最后错误。
 */
export async function withRetry<T>(options: WithRetryOptions<T>): Promise<T> {
  const { policy, retryLog, operation, extractError, requestId = `req_${Math.random().toString(36).slice(2, 8)}`, onRetry } = options;

  // 从日志折叠已有重试计数（重启后不归零）
  let attempt = retryLog.count(requestId);

  while (true) {
    const result = await operation();
    const error = extractError(result);
    if (!error) return result; // 成功

    // 检查是否可重试
    if (!policy.retryableCodes.includes(error.code) || attempt >= policy.maxRetries) {
      throw new Error(`[retry:${error.code}] ${error.message} (已重试 ${attempt} 次)`);
    }

    // 记录重试事件（durable）
    const event: RetryEvent = {
      requestId,
      attempt,
      code: error.code,
      message: error.message,
      timestamp: new Date().toISOString(),
    };
    retryLog.append(event);
    onRetry?.(event);

    const delay = backoffDelay(policy, attempt, error.retryAfterMs);
    await new Promise((r) => setTimeout(r, delay));
    attempt++;
  }
}
