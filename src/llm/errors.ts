/**
 * 稳定错误码分类（借鉴 deepseek-harness 的 LlmError 设计）。
 *
 * 目标：把适配层散落的 HTTP 错误判断，收敛成稳定 code 分类。
 * 上层（重试/压缩/告警）只需按 code 白名单决策，不用关心具体 HTTP 状态。
 *
 * code 语义：
 *   AUTH                    —— 认证失败（401/403），不重试
 *   RATE_LIMIT              —— 限流（429），重试（等 Retry-After）
 *   SERVER                  —— 服务端错误（5xx），重试
 *   CONTEXT_WINDOW_EXCEEDED —— 上下文超限（400 特定），不重试但要压缩
 *   QUOTA_EXCEEDED          —— 额度用尽（429 特定），不重试（要充值/换供应商）
 *   INVALID_REQUEST         —— 请求非法（400 其他），不重试
 *   NO_PROVIDER             —— 没有可用适配器
 *   NETWORK                 —— 网络错误（fetch 失败），重试
 */

export type LlmErrorCode =
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'SERVER'
  | 'CONTEXT_WINDOW_EXCEEDED'
  | 'QUOTA_EXCEEDED'
  | 'INVALID_REQUEST'
  | 'NO_PROVIDER'
  | 'NETWORK'
  | 'EMPTY_RESPONSE';

export class LlmError extends Error {
  readonly code: LlmErrorCode;
  /** HTTP 状态码（网络错误时为 null） */
  readonly status: number | null;
  /** 供应商建议的重试等待 ms（Retry-After） */
  readonly retryAfterMs: number | null;

  constructor(code: LlmErrorCode, message: string, opts: { status?: number | null; retryAfterMs?: number | null } = {}) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.status = opts.status ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

/** 是否可重试（按 code 白名单） */
export function isRetryable(code: LlmErrorCode): boolean {
  return code === 'RATE_LIMIT' || code === 'SERVER' || code === 'NETWORK' || code === 'EMPTY_RESPONSE';
}

/**
 * HTTP 状态 → 稳定 code 映射。
 * 借鉴 dsh 的 httpErrorCode()：401/403→AUTH，429→RATE_LIMIT（特定→QUOTA），5xx→SERVER，400→CONTEXT/INVALID
 */
export function httpStatusToCode(status: number, bodyHint?: string): LlmErrorCode {
  switch (status) {
    case 401:
    case 403:
      return 'AUTH';
    case 429: {
      // 429 可能是限流也可能是额度用尽（看响应体提示）
      const text = (bodyHint ?? '').toLowerCase();
      if (text.includes('insufficient') || text.includes('balance') || text.includes('quota') || text.includes('credit')) {
        return 'QUOTA_EXCEEDED';
      }
      return 'RATE_LIMIT';
    }
    case 500:
    case 502:
    case 503:
    case 504:
      return 'SERVER';
    case 400: {
      // 400 可能是上下文超限（看响应体提示）
      const text = (bodyHint ?? '').toLowerCase();
      if (text.includes('context') || text.includes('token') || text.includes('length') || text.includes('窗口') || text.includes('超限')) {
        return 'CONTEXT_WINDOW_EXCEEDED';
      }
      return 'INVALID_REQUEST';
    }
    default:
      return status >= 500 ? 'SERVER' : 'INVALID_REQUEST';
  }
}

/** 网络错误（fetch 抛出的 TypeError 等）→ NETWORK */
export function networkErrorToCode(err: unknown): LlmErrorCode | null {
  if (err instanceof TypeError && /fetch|network|abort/i.test(err.message)) {
    return 'NETWORK';
  }
  // AbortError → NETWORK（超时/取消）
  if (err instanceof Error && err.name === 'AbortError') {
    return 'NETWORK';
  }
  return null;
}

/** 解析 Retry-After 头（秒） */
export function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const sec = Number(header);
  if (!Number.isNaN(sec)) return sec * 1000;
  // HTTP-date 格式（忽略，返回默认）
  return null;
}
