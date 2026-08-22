/**
 * 轻量请求错误重试策略：对标 deepseek-harness 的 agent/request-error waterfall。
 *
 * 默认行为：不重试（undefined）。调用方可注入自定义策略。
 * 内置默认策略：429/5xx + 可重试 code 时重试一次（指数退避）。
 */

import { isRetryable, type LlmErrorCode } from './errors';

export type RequestErrorAction = { kind: 'retry'; delayMs?: number } | undefined;

export interface RequestErrorContext {
  turn: number;
  step: number;
  provider?: string;
  failure: { code: LlmErrorCode | string; message: string; status?: number | null };
  /** 外部传入的重试预算（剩余可重试次数） */
  remainingRetries?: number;
}

export type RequestErrorPolicy = (ctx: RequestErrorContext) => Promise<RequestErrorAction> | RequestErrorAction;

/** 默认策略：可重试 code 且还有预算时，延迟后重试一次 */
export function defaultRequestErrorPolicy(
  ctx: RequestErrorContext,
): RequestErrorAction {
  const code = ctx.failure.code as LlmErrorCode;
  const retryable = isRetryable(code) || ctx.failure.status === 429 || (ctx.failure.status !== null && ctx.failure.status !== undefined && ctx.failure.status >= 500);
  if (!retryable) return undefined;
  if ((ctx.remainingRetries ?? 1) <= 0) return undefined;
  // 429 尊重 Retry-After 语义由上层传入 delay，这里给 500ms 基准
  return { kind: 'retry', delayMs: 500 };
}

export function isRetryAction(action: RequestErrorAction): action is { kind: 'retry'; delayMs?: number } {
  return action?.kind === 'retry';
}
